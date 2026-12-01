// @effect-diagnostics nodeBuiltinImport:off -- Load the packaged extension script into the test VM.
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
});
