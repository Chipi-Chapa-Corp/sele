import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  persistClientSettingsUpdate,
} from "~/hooks/useSettings";
import type { RightPanelSurface } from "~/rightPanelStore";
import { act, render, stubGlobal } from "../../test/render";
import { ChatRightPanel } from "./chat/ChatRightPanel";
import { RightPanelTabs, type RightPanelTabsProps } from "./RightPanelTabs";
import { subscribePreviewAction } from "./preview/previewActionBus";

const navigateHistory = vi.hoisted(() => vi.fn());
const showContextMenu = vi.hoisted(() => vi.fn());
vi.mock("../navigationHistory", () => ({ canNavigateHistory: () => true, navigateHistory }));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ contextMenu: { show: showContextMenu } }) as never,
}));

const SIDE_CHAT_TITLE = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة (v2)";
vi.mock(import("../state/threads"), async (original) => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const sideChatShellAtom = EffectAtom.make(() => ({
    title: SIDE_CHAT_TITLE,
    lineage: { sideChat: true },
    runtime: null,
  }));
  const emptyShellAtom = EffectAtom.make(null);
  return {
    ...(await original()),
    environmentThreadShells: {
      quietThreadShellAtom: (ref: { readonly threadId: string }) =>
        ref.threadId === "side-chat-1" ? sideChatShellAtom : emptyShellAtom,
    } as never,
  };
});

const BROWSER_SURFACE: RightPanelSurface = {
  id: "browser:tab-1",
  kind: "preview",
  resourceId: "tab-1",
};
const DIFF_SURFACE: RightPanelSurface = { id: "diff", kind: "diff" };

function panel(
  activeSurface: RightPanelSurface,
  surfaces: RightPanelSurface[] = [BROWSER_SURFACE, DIFF_SURFACE],
  chat = false,
  overrides: Partial<RightPanelTabsProps> = {},
) {
  const noop = () => {};
  const props: RightPanelTabsProps = {
    mode: "inline",
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: true,
      isWeb: true,
      isDesktop: false,
    }),
    surfaces,
    environmentId: EnvironmentId.make("environment-local"),
    activeSurfaceId: activeSurface.id,
    pendingSurfaceIds: new Set(),
    previewSessions: {},
    desktopByTabId: {},
    terminalLabelsById: new Map(),
    onActivate: noop,
    onCloseSurface: noop,
    onCloseSelectedSurfaces: noop,
    onCloseOtherSurfaces: noop,
    onCloseSurfacesToRight: noop,
    onCloseAllSurfaces: noop,
    onCopyFilePath: noop,
    onAddBrowser: noop,
    onAddBrowserInProfile: noop,
    onAddTerminal: noop,
    onAddDiff: noop,
    onAddFiles: noop,
    onAddPullRequest: noop,
    onAddPullRequests: noop,
    onAddDevice: noop,
    browserAvailable: true,
    terminalAvailable: true,
    diffAvailable: true,
    filesAvailable: true,
    pullRequestAvailable: true,
    pullRequestsAvailable: true,
    deviceAvailable: true,
    children: (
      <div data-testid="surface-content">
        {/* Stands in for ServerBrowserSurface, whose page canvas handles thumb buttons itself. */}
        <canvas data-testid="page-canvas" onMouseUp={(event) => event.preventDefault()} />
        <InputGroup>
          <InputGroupInput aria-label="Address" />
          <InputGroupAddon data-testid="address-addon" align="inline-end" />
        </InputGroup>
      </div>
    ),
  };
  if (chat) {
    return (
      <ChatRightPanel
        {...props}
        {...overrides}
        threadRef={{
          environmentId: EnvironmentId.make("environment-local"),
          threadId: ThreadId.make("thread-1"),
        }}
        sheet={false}
        maximized={false}
        workspaceLayoutElement={null}
        widthStorageKey={undefined}
        sheetAnimationDurationMs={0}
        onCloseSheet={noop}
      />
    );
  }
  return <RightPanelTabs {...props} {...overrides} />;
}

it("uses the saved right panel width after switching chats", async () => {
  await page.viewport(1100, 800);
  const key = "t3code:preview-panel-width";
  const saved = localStorage.getItem(key);
  localStorage.setItem(key, JSON.stringify(410));
  try {
    // Chat switches can remount the pane and select a different surface.
    for (const surface of [BROWSER_SURFACE, DIFF_SURFACE]) {
      await using screen = await render(
        <div style={{ width: 1000 }}>{panel(surface, [BROWSER_SURFACE, DIFF_SURFACE], true)}</div>,
      );
      const host = screen
        .getByTestId("surface-content")
        .element()
        .closest<HTMLElement>('[data-preview-panel-mode="inline"]');
      expect(host?.style.getPropertyValue("--resizable-width")).toBe("410px");
    }
  } finally {
    if (saved === null) localStorage.removeItem(key);
    else localStorage.setItem(key, saved);
  }
});

it("hides a workspace shortcut without closing its active surface", async () => {
  await ensureClientSettingsHydrated();
  const saved = getClientSettings();
  const persistInMemory = async () => {};
  await using screen = await render(panel(BROWSER_SURFACE));
  try {
    const group = () =>
      screen
        .getByTestId("surface-content")
        .element()
        .closest('[data-preview-panel-mode="inline"]')
        ?.querySelector('[data-right-panel-group="browser"]');
    expect(group()).not.toBeNull();
    await act(async () => {
      await persistClientSettingsUpdate(
        (current) => ({
          ...current,
          rightPanelGroupVisibility: {
            ...current.rightPanelGroupVisibility,
            browser: "never",
          },
        }),
        persistInMemory,
      );
    });
    await vi.waitFor(() => expect(group()).toBeNull());
    await expect.element(screen.getByTestId("surface-content")).toBeVisible();
  } finally {
    await act(async () => {
      await persistClientSettingsUpdate(() => saved, persistInMemory);
    });
  }
});

// Chromium focuses on an uncancelled mousedown and runs history back/forward on an
// uncancelled button 3/4 mouseup.
function releaseThumbButton(
  target: Element,
  button: 3 | 4,
): { focusMoved: boolean; routerMoved: boolean } {
  const focused = document.activeElement;
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button });
  const up = new MouseEvent("mouseup", { bubbles: true, cancelable: true, button });
  target.dispatchEvent(down);
  target.dispatchEvent(up);
  return {
    focusMoved: !down.defaultPrevented || document.activeElement !== focused,
    routerMoved: !up.defaultPrevented,
  };
}

const STAYS_PUT = { focusMoved: false, routerMoved: false };

describe("right panel thumb buttons", () => {
  it("go back and forward in the active browser tab instead of the app router", async () => {
    const actions: string[] = [];
    using _subscription = { [Symbol.dispose]: subscribePreviewAction((a) => actions.push(a)) };
    await using screen = await render(panel(BROWSER_SURFACE));
    const tabStrip = screen.container.querySelector("[data-right-panel-tabbar]")!;
    const content = screen.getByTestId("surface-content").element();

    expect(releaseThumbButton(tabStrip, 3)).toEqual(STAYS_PUT);
    expect(releaseThumbButton(content, 4)).toEqual(STAYS_PUT);
    // The address addon focuses its input on press; a thumb press must leave focus alone.
    expect(releaseThumbButton(screen.getByTestId("address-addon").element(), 3)).toEqual(STAYS_PUT);
    expect(actions).toEqual(["back", "forward", "back"]);

    // The page canvas already went back in the tab; the panel must not go back a second time.
    releaseThumbButton(screen.getByTestId("page-canvas").element(), 3);
    expect(actions).toEqual(["back", "forward", "back"]);
  });
});

describe("add surface launcher", () => {
  it("opens the surface the arrow keys moved to, also from an unavailable one", async () => {
    const onAddTerminal = vi.fn();
    const onAddFiles = vi.fn();
    await using screen = await render(
      panel(DIFF_SURFACE, [], false, {
        open: true,
        activeSurfaceId: null,
        children: null,
        browserAvailable: false,
        onAddTerminal,
        onAddFiles,
      }),
    );
    const launcher = screen.getByRole("group", { name: "Open a surface" });
    launcher.element().focus();
    await userEvent.keyboard("{Tab}");
    await expect.element(launcher.getByRole("button", { name: /^Browser/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(launcher.getByRole("button", { name: /^Terminal/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(onAddTerminal).not.toHaveBeenCalled();
    expect(onAddFiles).toHaveBeenCalledTimes(1);
  });

  it("hides the kind's add button and stops taking Mod+T and the desktop menu action once that kind cannot add a tab", async () => {
    const menuListeners = new Set<(action: string) => void>();
    using _bridge = stubGlobal("desktopBridge", {
      onMenuAction: (listener: (action: string) => void) => {
        menuListeners.add(listener);
        return () => menuListeners.delete(listener);
      },
    });
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const onAddPullRequest = vi.fn();
    const tabs = (pullRequestAvailable: boolean) => (
      <RightPanelTabs
        {...(panel(DIFF_SURFACE).props as RightPanelTabsProps)}
        open
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        browserAvailable
        terminalAvailable={false}
        diffAvailable={false}
        filesAvailable={false}
        pullRequestAvailable={pullRequestAvailable}
        onAddPullRequest={onAddPullRequest}
        pullRequestsAvailable={false}
        deviceAvailable={false}
      >
        {null}
      </RightPanelTabs>
    );
    const pressModT = async () => {
      const event = new KeyboardEvent("keydown", {
        key: "t",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(() => {
        document.body.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    await using screen = await render(tabs(true));
    const addButton = screen.getByRole("button", { name: "Pull request" });

    expect(await pressModT()).toBe(true);
    expect(onAddPullRequest).toHaveBeenCalledTimes(1);

    // The browser can still add tabs, but not to the Git kind that is shown.
    await screen.rerender(tabs(false));
    expect(addButton.query()).toBeNull();
    expect(menuListeners.size).toBe(0);
    expect(await pressModT()).toBe(false);
    expect(onAddPullRequest).toHaveBeenCalledTimes(1);
  });
});

describe("tab sizing", () => {
  it("stretches group tabs and nested tabs across the full available width even with long titles", async () => {
    const container = document.createElement("div");
    container.style.cssText = "width: 480px; height: 300px; display: flex;";
    const term1: RightPanelSurface = {
      id: "terminal:1",
      kind: "terminal",
      resourceId: "1",
      terminalIds: ["1"],
      activeTerminalId: "1",
    };
    const term2: RightPanelSurface = {
      id: "terminal:2",
      kind: "terminal",
      resourceId: "2",
      terminalIds: ["2"],
      activeTerminalId: "2",
    };
    const baseProps = panel(term1).props as RightPanelTabsProps;
    const renderTabs = (list: readonly RightPanelSurface[]) => (
      <RightPanelTabs
        {...baseProps}
        mode="inline"
        surfaces={list}
        terminalLabelsById={
          new Map([
            ["1", "Short"],
            [
              "2",
              "A very long terminal title that definitely exceeds four hundred pixels wide on screen",
            ],
          ])
        }
      >
        {null}
      </RightPanelTabs>
    );
    await using screen = await render(renderTabs([term1, term2, DIFF_SURFACE]), { container });
    const tabbar = screen.container.querySelector<HTMLElement>("[data-right-panel-tabbar]")!;
    const toggleGroup = tabbar.querySelector<HTMLElement>('[data-slot="toggle-group"]')!;
    const groupButtons = [...tabbar.querySelectorAll<HTMLElement>("[data-right-panel-group]")];
    const tabList = screen.container.querySelector<HTMLElement>("[data-right-panel-tab-list]")!;
    const viewport = tabList.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const tabs = [...viewport.querySelectorAll<HTMLElement>("[data-active-tab]")];

    // Group row leaves only the space for Maximize + Toggle panel (80px) and fills the rest equally.
    expect(getComputedStyle(tabbar).paddingRight).toBe("80px");
    expect(Math.round(toggleGroup.getBoundingClientRect().width)).toBe(
      Math.round(tabbar.getBoundingClientRect().width - 88),
    );
    const groupWidths = groupButtons.map((button) =>
      Math.round(button.getBoundingClientRect().width),
    );
    expect(Math.max(...groupWidths) - Math.min(...groupWidths)).toBeLessThanOrEqual(1);

    // Two tabs share the full nested tab strip equally and truncate without triggering overflow.
    expect(viewport.scrollWidth).toBe(viewport.clientWidth);
    expect(tabs).toHaveLength(2);
    expect(
      Math.abs(tabs[0]!.getBoundingClientRect().width - tabs[1]!.getBoundingClientRect().width),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.round(
        tabs[0]!.getBoundingClientRect().width + tabs[1]!.getBoundingClientRect().width + 4,
      ),
    ).toBe(viewport.clientWidth);
    expect(screen.container.querySelector('[aria-label="Scroll panel tabs"]')).toBeNull();

    // Adding enough tabs to hit the per-tab minimum overflows and enables scroll controls.
    const overflowSurfaces: RightPanelSurface[] = Array.from({ length: 16 }, (_, index) => ({
      id: `terminal:${index}`,
      kind: "terminal",
      resourceId: `${index}`,
      terminalIds: [`${index}`],
      activeTerminalId: `${index}`,
    }));
    await screen.rerender(renderTabs(overflowSurfaces));
    await expect.element(screen.getByRole("button", { name: "Scroll tabs right" })).toBeVisible();
    expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
  });
});

describe("preview file tab context menu", () => {
  it("offers Keep open on preview file tabs and omits it on kept file tabs", async () => {
    showContextMenu.mockReset();
    const previewFile: RightPanelSurface = {
      id: "file:src/preview.ts",
      kind: "file",
      relativePath: "src/preview.ts",
      revealLine: null,
      revealRequestId: 1,
      tabMode: "preview",
    };
    const keptFile: RightPanelSurface = {
      id: "file:src/kept.ts",
      kind: "file",
      relativePath: "src/kept.ts",
      revealLine: null,
      revealRequestId: 2,
    };
    const onKeepFile = vi.fn();
    await using screen = await render(
      <RightPanelTabs
        {...(panel(previewFile).props as RightPanelTabsProps)}
        surfaces={[previewFile, keptFile]}
        activeSurfaceId={previewFile.id}
        onKeepFile={onKeepFile}
      >
        {null}
      </RightPanelTabs>,
    );

    showContextMenu.mockResolvedValueOnce("keep-open");
    await act(async () => {
      screen
        .getByRole("button", { name: "preview.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(onKeepFile).toHaveBeenCalledWith("src/preview.ts");
    });
    const previewItems = showContextMenu.mock.calls[0]?.[0] as Array<{ id: string; label: string }>;
    expect(previewItems).toContainEqual({ id: "keep-open", label: "Keep open" });

    showContextMenu.mockResolvedValueOnce(null);
    await act(async () => {
      screen
        .getByRole("button", { name: "kept.ts" })
        .element()
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => {
      expect(showContextMenu).toHaveBeenCalledTimes(2);
    });
    const keptItems = showContextMenu.mock.calls[1]?.[0] as Array<{ id: string; label: string }>;
    expect(keptItems.some((item) => item.id === "keep-open")).toBe(false);
  });
});

describe("side chat tab", () => {
  it("lays a right-to-left title out right to left in its tooltip", async () => {
    const sideChat: RightPanelSurface = {
      id: "thread:side-chat-1",
      kind: "thread",
      threadId: ThreadId.make("side-chat-1"),
    };
    await using screen = await render(panel(sideChat, [sideChat, DIFF_SURFACE]));
    await screen.getByText(SIDE_CHAT_TITLE, { exact: true }).hover();
    await vi.waitFor(() => {
      expect(page.getByText(SIDE_CHAT_TITLE, { exact: true }).all()).toHaveLength(2);
    });
    const tooltipTitle = page.getByText(SIDE_CHAT_TITLE, { exact: true }).last();
    await expect.element(tooltipTitle).toBeVisible();
    expect(tooltipTitle.element().closest("button")).toBeNull();
    expect(tooltipTitle.element().getAttribute("dir")).toBe("rtl");
  });
});

describe("subagents and git groups", () => {
  it("exposes Subagents as its own group and lets a subagent tab reopen the overview", async () => {
    const onAddSubagents = vi.fn();
    const subagentId = ThreadId.make("subagent-1");
    const subagentThread: RightPanelSurface = {
      id: `thread:${subagentId}`,
      kind: "thread",
      threadId: subagentId,
    };
    const subagentsSurface: RightPanelSurface = { id: "subagents", kind: "subagents" };
    const subagentIds = new Set([subagentId]);
    const renderPanel = (activeSurface: RightPanelSurface, surfaces: RightPanelSurface[]) => (
      <RightPanelTabs
        {...(panel(activeSurface, surfaces).props as RightPanelTabsProps)}
        open
        onAddSubagents={onAddSubagents}
        subagentsAvailable
        subagentsStatus="running"
        subagentThreadIds={subagentIds}
      >
        {null}
      </RightPanelTabs>
    );

    await using screen = await render(renderPanel(DIFF_SURFACE, [DIFF_SURFACE]));
    const subagentsButton = screen.container.querySelector<HTMLElement>(
      '[data-right-panel-group="subagents"]',
    );
    expect(subagentsButton).not.toBeNull();
    subagentsButton!.click();
    expect(onAddSubagents).toHaveBeenCalledTimes(1);

    await screen.rerender(renderPanel(subagentThread, [DIFF_SURFACE, subagentThread]));
    const addSubagentsButton = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="button"][aria-label="Subagents"]',
    );
    expect(addSubagentsButton).not.toBeNull();
    addSubagentsButton!.click();
    expect(onAddSubagents).toHaveBeenCalledTimes(2);

    await screen.rerender(
      renderPanel(subagentsSurface, [DIFF_SURFACE, subagentsSurface, subagentThread]),
    );
    expect(
      screen.container.querySelector('[data-slot="button"][aria-label="Subagents"]'),
    ).toBeNull();
  });

  it("keeps the Git group available when only linked items or pull requests are available", async () => {
    const onAddPullRequests = vi.fn();
    await using screen = await render(
      <RightPanelTabs
        {...(panel(BROWSER_SURFACE, [BROWSER_SURFACE]).props as RightPanelTabsProps)}
        open
        diffAvailable={false}
        pullRequestAvailable={false}
        pullRequestsAvailable
        onAddPullRequests={onAddPullRequests}
      >
        {null}
      </RightPanelTabs>,
    );
    const gitButton = screen.container.querySelector<HTMLElement>('[data-right-panel-group="git"]');
    expect(gitButton).not.toBeNull();
    gitButton!.click();
    expect(onAddPullRequests).toHaveBeenCalledTimes(1);
  });

  it("hides Used only groups until they have content and reveals them when used", async () => {
    const onAddDevice = vi.fn();
    const onAddDashboard = vi.fn();
    const onAddSubagents = vi.fn();
    const onAddServers = vi.fn();
    const renderTabs = (usedGroups: RightPanelTabsProps["usedGroups"]) => (
      <RightPanelTabs
        {...(panel(DIFF_SURFACE, [DIFF_SURFACE]).props as RightPanelTabsProps)}
        open
        deviceAvailable
        subagentsAvailable
        onAddDashboard={onAddDashboard}
        onAddDevice={onAddDevice}
        onAddSubagents={onAddSubagents}
        onAddServers={onAddServers}
        usedGroups={usedGroups}
      >
        {null}
      </RightPanelTabs>
    );

    await using screen = await render(
      renderTabs({ device: false, subagents: false, servers: true }),
    );
    expect(screen.container.querySelector('[data-right-panel-group="dashboard"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-right-panel-group="device"]')).toBeNull();
    expect(screen.container.querySelector('[data-right-panel-group="subagents"]')).toBeNull();
    expect(screen.container.querySelector('[data-right-panel-group="servers"]')).toBeNull();

    await screen.rerender(renderTabs({ device: true, subagents: true, servers: true }));
    const dashboardButton = screen.container.querySelector<HTMLElement>(
      '[data-right-panel-group="dashboard"]',
    );
    const deviceButton = screen.container.querySelector<HTMLElement>(
      '[data-right-panel-group="device"]',
    );
    const subagentsButton = screen.container.querySelector<HTMLElement>(
      '[data-right-panel-group="subagents"]',
    );
    expect(dashboardButton).not.toBeNull();
    expect(deviceButton).not.toBeNull();
    expect(subagentsButton).not.toBeNull();
    dashboardButton!.click();
    deviceButton!.click();
    subagentsButton!.click();
    expect(onAddDashboard).toHaveBeenCalledTimes(1);
    expect(onAddDevice).toHaveBeenCalledTimes(1);
    expect(onAddSubagents).toHaveBeenCalledTimes(1);
  });
});

// regression: #19079
it("closes the tab even when the pointer moves past the drag threshold", async () => {
  const onCloseSurface = vi.fn();
  const onMoveSurfaces = vi.fn();
  await using screen = await render(
    panel(BROWSER_SURFACE, undefined, false, { onCloseSurface, onMoveSurfaces }),
  );
  const close = screen.getByRole("button", { name: "Close Browser" }).element();
  const pointer = (type: string, clientX: number) =>
    close.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: "mouse",
        buttons: type === "pointerup" ? 0 : 1,
        clientX,
      }),
    );
  await act(() => {
    pointer("pointerdown", 100);
    pointer("pointermove", 20);
    pointer("pointerup", 20);
    close.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(onMoveSurfaces).not.toHaveBeenCalled();
  expect(onCloseSurface).toHaveBeenCalledExactlyOnceWith(BROWSER_SURFACE);
});

// regression: #67674
it("activates the tab when a stray move interrupts a press that never left it", async () => {
  const onActivate = vi.fn();
  const onMoveSurfaces = vi.fn();
  const fileA: RightPanelSurface = {
    id: "file:a.ts",
    kind: "file",
    relativePath: "a.ts",
    revealLine: null,
    revealRequestId: 0,
  };
  const fileB: RightPanelSurface = {
    id: "file:b.ts",
    kind: "file",
    relativePath: "b.ts",
    revealLine: null,
    revealRequestId: 0,
  };
  await using screen = await render(
    panel(fileA, [fileA, fileB], false, { onActivate, onMoveSurfaces }),
  );
  const tab = screen.getByRole("button", { name: "b.ts", exact: true }).element();
  const { x, y } = tab.getBoundingClientRect();
  const pointer = (type: string, clientX: number, clientY: number) =>
    tab.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerType: "mouse",
        buttons: type === "pointerup" ? 0 : 1,
        clientX,
        clientY,
      }),
    );
  // macOS fullscreen on a secondary display reports one move offset by that display's position.
  await act(() => pointer("pointerdown", x + 5, y + 5));
  await act(() => pointer("pointermove", x + 245, y + 905));
  await act(() => {
    pointer("pointerup", x + 5, y + 5);
    tab.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
  expect(onMoveSurfaces).not.toHaveBeenCalled();
  expect(onActivate).toHaveBeenCalledOnce();
});

it("reorders the tab when the final move already reports the button released", async () => {
  const onMoveSurfaces = vi.fn();
  const fileA: RightPanelSurface = {
    id: "file:a.ts",
    kind: "file",
    relativePath: "a.ts",
    revealLine: null,
    revealRequestId: 0,
  };
  const fileB: RightPanelSurface = {
    id: "file:b.ts",
    kind: "file",
    relativePath: "b.ts",
    revealLine: null,
    revealRequestId: 0,
  };
  await using screen = await render(panel(fileA, [fileA, fileB], false, { onMoveSurfaces }));
  const tab = screen.getByRole("button", { name: "b.ts", exact: true }).element();
  const target = screen.getByRole("button", { name: "a.ts", exact: true }).element();
  const { x, y } = tab.getBoundingClientRect();
  const end = target.getBoundingClientRect().x;
  const pointer = (type: string, clientX: number, buttons: number) =>
    act(() => {
      tab.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          isPrimary: true,
          pointerType: "mouse",
          buttons,
          clientX,
          clientY: y + 5,
        }),
      );
    });
  await pointer("pointerdown", x + 5, 1);
  await pointer("pointermove", x - 5, 1);
  await pointer("pointermove", x - 15, 1);
  await pointer("pointermove", end, 1);
  await pointer("pointermove", end, 0);
  await pointer("pointerup", end, 0);
  expect(onMoveSurfaces).toHaveBeenCalledExactlyOnceWith([fileB.id], fileA.id);
});
