// oxlint-disable effecttsgo/node-builtin-import -- Load the packaged extension script into the test VM.
import * as NodeFSP from "node:fs/promises";
import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

const background = new URL("../../resources/sele-browser-extension/background.js", import.meta.url);

async function browserFixture() {
  const tab = { id: 1, title: "Conversation list", url: "about:blank", active: false };
  let nextTabId = 0;
  const createTab = vi.fn(async () => (++nextTabId === 1 ? tab : { ...tab, id: nextTabId }));
  const detach = vi.fn(async () => {});
  let emulatedFocus = false;
  let pressed = false;
  const sendCommand = vi.fn(
    async (_target: { tabId: number }, method: string, params: Record<string, unknown>) => {
      switch (method) {
        case "Emulation.setFocusEmulationEnabled":
          emulatedFocus = params.enabled === true;
          break;
        case "Page.navigate":
          tab.url = String(params.url);
          break;
        case "Input.dispatchMouseEvent":
          if (!emulatedFocus) break;
          if (params.type === "mousePressed") pressed = true;
          if (params.type === "mouseReleased" && pressed) tab.url += "#conversation";
          break;
      }
    },
  );
  const event = { addListener: () => {} };
  const storage = { get: async () => ({}), set: async () => {}, setAccessLevel: async () => {} };
  const invoke = NodeVM.runInNewContext(`${await NodeFSP.readFile(background, "utf8")}\nhandle`, {
    URL,
    crypto: globalThis.crypto,
    chrome: {
      alarms: { onAlarm: event },
      runtime: { onStartup: event, onInstalled: event, onMessage: event },
      storage: { local: storage, session: storage },
      tabs: { create: createTab, get: async () => tab, onRemoved: event },
      debugger: { attach: async () => {}, detach, onEvent: event, onDetach: event, sendCommand },
    },
  }) as (method: string, params: Record<string, unknown>) => Promise<unknown>;
  const owner = "test-chat";
  const command = (method: string, params: Record<string, unknown>) =>
    invoke("executeCdp", { owner, tabId: tab.id, method, params });
  await invoke("createTab", { owner });
  return { tab, createTab, detach, sendCommand, command, invoke };
}

describe("paired Chromium extension input", () => {
  it("delivers a click in a background tab without making it active", async () => {
    const { tab, createTab, command } = await browserFixture();
    await command("Page.navigate", { url: "https://example.com/inbox" });
    await command("Input.dispatchMouseEvent", { type: "mousePressed", button: "left" });
    await command("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left" });

    expect(createTab).toHaveBeenCalledWith({ active: false, url: "about:blank" });
    expect(tab).toMatchObject({ active: false, url: "https://example.com/inbox#conversation" });
  });

  it("keeps new tabs available while a command in another tab is pending", async () => {
    const { command, invoke, createTab, sendCommand } = await browserFixture();
    await command("Page.navigate", { url: "https://example.com/inbox" });
    const started = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    sendCommand.mockImplementationOnce(async () => {
      started.resolve();
      await blocked.promise;
    });
    const pending = command("Runtime.evaluate", { expression: "pending" });
    await started.promise;
    const sameTab = command("Page.getLayoutMetrics", {});
    const anotherTab = invoke("createTab", { owner: "another-chat" });
    try {
      await vi.waitFor(() => expect(createTab).toHaveBeenCalledTimes(2));
      expect(sendCommand.mock.calls.some(([, method]) => method === "Page.getLayoutMetrics")).toBe(
        false,
      );
    } finally {
      blocked.resolve();
      await Promise.all([pending, sameTab, anotherTab]);
    }
  });

  it("cleans up an attachment if Chrome cannot initialize focus emulation", async () => {
    const { command, detach, sendCommand, tab } = await browserFixture();
    sendCommand.mockRejectedValueOnce(new Error("Unable to emulate focus"));

    await expect(command("Page.navigate", { url: "https://example.com/inbox" })).rejects.toThrow(
      "Unable to emulate focus",
    );
    expect(detach).toHaveBeenCalledWith({ tabId: tab.id });
    expect(tab.url).toBe("about:blank");
  });

  it("lists existing user web tabs alongside chat-owned tabs while hiding foreign chats", async () => {
    const userTab = { id: 10, title: "Docs", url: "https://example.com/docs", active: true };
    const ownTab = { id: 11, title: "Chat A", url: "https://example.com/a", active: false };
    const otherTab = { id: 12, title: "Chat B", url: "https://example.com/b", active: false };
    const internalTab = { id: 13, title: "Settings", url: "chrome://settings", active: false };
    const createdQueue = [ownTab, otherTab];
    const allTabs = [userTab, internalTab];
    const event = { addListener: () => {} };
    const storage = { get: async () => ({}), set: async () => {}, setAccessLevel: async () => {} };
    const invoke = NodeVM.runInNewContext(`${await NodeFSP.readFile(background, "utf8")}\nhandle`, {
      URL,
      crypto: globalThis.crypto,
      chrome: {
        alarms: { onAlarm: event },
        runtime: { onStartup: event, onInstalled: event, onMessage: event },
        storage: { local: storage, session: storage },
        tabs: {
          create: async () => {
            const next = createdQueue.shift()!;
            allTabs.push(next);
            return next;
          },
          get: async (id: number) => allTabs.find((entry) => entry.id === id)!,
          query: async () => [...allTabs],
          onRemoved: event,
        },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          onEvent: event,
          onDetach: event,
          sendCommand: async () => ({}),
        },
      },
    }) as (method: string, params: Record<string, unknown>) => Promise<unknown>;

    await invoke("createTab", { owner: "chat-a" });
    await invoke("createTab", { owner: "chat-b" });

    const tabsForA = (await invoke("getTabs", { owner: "chat-a" })) as Array<{
      id: number;
      owned: boolean;
    }>;
    expect(tabsForA.map((entry) => ({ id: entry.id, owned: entry.owned }))).toEqual([
      { id: 10, owned: false },
      { id: 11, owned: true },
    ]);
  });

  it("intercepts file choosers during agent input, forwards them, and restores native pickers after the lease", async () => {
    const tab = { id: 2, title: "Upload", url: "https://example.com/upload", active: false };
    type Listener = (source: { tabId: number }, method: string, params: unknown) => void;
    const listeners: Listener[] = [];
    const commands: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    const sent: Array<Record<string, unknown>> = [];
    const event = { addListener: () => {} };
    const storage = { get: async () => ({}), set: async () => {}, setAccessLevel: async () => {} };

    class FakeWebSocket {
      static readonly OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }
      send(data: string) {
        sent.push(JSON.parse(data) as Record<string, unknown>);
      }
      close() {}
    }

    const context = NodeVM.runInNewContext(
      `${await NodeFSP.readFile(background, "utf8")}\n({ handle, connect })`,
      {
        URL,
        WebSocket: FakeWebSocket,
        crypto: globalThis.crypto,
        setInterval: () => 0,
        clearInterval: () => {},
        setTimeout: (fn: () => void, ms: number) => {
          const entry = { fn, ms, cleared: false };
          timers.push(entry);
          return entry;
        },
        clearTimeout: (entry: { cleared: boolean } | null) => {
          if (entry) entry.cleared = true;
        },
        chrome: {
          alarms: { onAlarm: event, get: async () => undefined, create: async () => {} },
          runtime: { onStartup: event, onInstalled: event, onMessage: event },
          storage: { local: storage, session: storage },
          tabs: {
            create: async () => tab,
            get: async () => tab,
            onRemoved: event,
          },
          debugger: {
            attach: async () => {},
            detach: async () => {},
            onEvent: { addListener: (listener: Listener) => listeners.push(listener) },
            onDetach: event,
            sendCommand: async (
              { tabId }: { tabId: number },
              method: string,
              params?: Record<string, unknown>,
            ) => {
              commands.push({ method, params });
              if (method === "Runtime.evaluate" && params?.expression === "0") {
                for (const listener of listeners) {
                  listener({ tabId }, "Page.fileChooserOpened", {
                    frameId: "frame-1",
                    mode: "selectMultiple",
                    backendNodeId: 77,
                  });
                }
              }
              return {};
            },
          },
        },
      },
    ) as {
      handle: (method: string, params: Record<string, unknown>) => Promise<unknown>;
      connect: (endpoint: string, reconnect?: boolean) => Promise<void>;
    };

    await context.connect("ws://127.0.0.1:12345/extension?token=abc", true);
    await context.handle("createTab", { owner: "chat-a" });
    await context.handle("executeCdp", {
      owner: "chat-a",
      tabId: tab.id,
      method: "Input.dispatchMouseEvent",
      params: { type: "mousePressed", button: "left" },
    });
    await context.handle("executeCdp", {
      owner: "chat-a",
      tabId: tab.id,
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseReleased", button: "left" },
    });

    expect(commands).toContainEqual({
      method: "Page.setInterceptFileChooserDialog",
      params: { enabled: true },
    });
    expect(sent).toContainEqual({
      event: {
        type: "fileChooser",
        tabId: tab.id,
        frameId: "frame-1",
        multiple: true,
        backendNodeId: 77,
      },
    });

    const leaseTimer = timers.findLast((timer) => !timer.cleared && timer.ms === 5000);
    expect(leaseTimer).toBeDefined();
    leaseTimer!.fn();

    expect(commands).toContainEqual({
      method: "Page.setInterceptFileChooserDialog",
      params: { enabled: false },
    });
  });
});
