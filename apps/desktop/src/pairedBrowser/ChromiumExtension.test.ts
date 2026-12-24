// oxlint-disable effecttsgo/node-builtin-import -- Load the packaged extension script into the test VM.
import * as NodeFSP from "node:fs/promises";
import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

const background = new URL("../../resources/sele-browser-extension/background.js", import.meta.url);

async function browserFixture() {
  const tab = { id: 1, title: "Conversation list", url: "about:blank", active: false };
  const createTab = vi.fn(async () => tab);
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
    setTimeout: () => 0,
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
  return { tab, createTab, detach, sendCommand, command };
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

  it("opens a page's new tab in the background and gives it to the chat whose click opened it", async () => {
    const tabs = [
      { id: 1, windowId: 7, title: "User tab", url: "https://example.com/user", active: true },
    ];
    type Listener = (source: { tabId: number }, method: string, params: unknown) => void;
    const listeners: Listener[] = [];
    let clicked = false;
    const event = { addListener: () => {} };
    const storage = { get: async () => ({}), set: async () => {}, setAccessLevel: async () => {} };
    const page = (tabId: number, payload: object) => {
      for (const listener of listeners)
        listener({ tabId }, "Runtime.bindingCalled", {
          name: "__seleOpenTab",
          payload: JSON.stringify(payload),
        });
    };
    const invoke = NodeVM.runInNewContext(`${await NodeFSP.readFile(background, "utf8")}\nhandle`, {
      URL,
      crypto: globalThis.crypto,
      setTimeout: () => 0,
      chrome: {
        alarms: { onAlarm: event },
        runtime: { onStartup: event, onInstalled: event, onMessage: event },
        storage: { local: storage, session: storage },
        windows: { get: async () => ({ focused: true }) },
        tabs: {
          create: async (options: { url: string; active: boolean; windowId?: number }) => {
            const tab = { windowId: 7, title: "", ...options, id: tabs.length + 1 };
            tabs.push(tab);
            return tab;
          },
          get: async (id: number) => tabs.find((tab) => tab.id === id)!,
          query: async () => tabs,
          onRemoved: event,
        },
        debugger: {
          attach: async () => {},
          detach: async () => {},
          onEvent: { addListener: (listener: Listener) => listeners.push(listener) },
          onDetach: event,
          // Chrome acknowledges the click first; the page's request precedes the next script result.
          sendCommand: async (
            { tabId }: { tabId: number },
            method: string,
            params?: { type?: string },
          ) => {
            if (params?.type === "mouseReleased") clicked = true;
            if (method === "Runtime.evaluate" && clicked)
              page(tabId, { key: "opened", url: "https://example.com/new" });
            return {};
          },
        },
      },
    }) as (method: string, params: Record<string, unknown>) => Promise<unknown>;
    const opened = () => tabs.filter((tab) => tab.url === "https://example.com/new");

    await invoke("createTab", { owner: "chat-a" });
    page(2, { key: "unprompted", url: "https://example.com/new" });
    await invoke("executeCdp", {
      owner: "chat-a",
      tabId: 2,
      method: "Input.dispatchMouseEvent",
      params: { type: "mousePressed" },
    });
    expect(opened()).toEqual([]);

    await invoke("executeCdp", {
      owner: "chat-a",
      tabId: 2,
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseReleased" },
    });
    expect(opened()).toMatchObject([{ id: 3, active: false, windowId: 7 }]);
    expect(await invoke("getTabs", { owner: "chat-a" })).toContainEqual(
      expect.objectContaining({ id: 3, owned: true }),
    );
  });
});
