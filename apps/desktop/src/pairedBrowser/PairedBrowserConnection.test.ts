import * as NodeEvents from "node:events";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";
import { PairedBrowserConnection, type Pairing } from "./PairedBrowserConnection.ts";

const extensionOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const firefoxOrigin = "moz-extension://4dfc482a-832c-41fd-96f2-79c2bbcf4d64";

function pairingStore() {
  let saved: Pairing | null = null;
  return {
    load: async () => saved,
    save: async (pairing: Pairing) => {
      saved = pairing;
    },
    clear: async () => {
      saved = null;
    },
  };
}

async function extension(address: string, origin = extensionOrigin) {
  const socket = new WebSocket(address, { origin });
  const tabs = new Map<number, { id: number; url: string; title: string; owner: string }>();
  let nextId = 0;
  const operated: string[] = [];
  socket.on("message", (data) => {
    const { id, method, params } = JSON.parse(data.toString());
    const tab = tabs.get(params.tabId);
    let result: unknown;
    switch (method) {
      case "createTab": {
        expect(params.foreground).toBe(false);
        const newTab = { id: ++nextId, url: "about:blank", title: "Test", owner: params.owner };
        tabs.set(newTab.id, newTab);
        result = newTab;
        break;
      }
      case "getTabs":
        // The old extension also reported tabs that it had not allocated to this caller.
        result = [
          { id: 100, url: "https://example.com/personal", title: "Personal" },
          ...tabs.values(),
        ];
        break;
      case "navigateFirefox":
        expect(tab?.owner).toBe(params.owner);
        tab!.url = params.url;
        operated.push(method);
        result = {};
        break;
      case "operateFirefox":
        expect(tab?.owner).toBe(params.owner);
        operated.push(params.action.eventType ?? params.action.type);
        result = params.action.type === "snapshot" ? { snapshot: '[field] textbox "Name"' } : {};
        break;
      case "executeCdp":
        expect(tab?.owner).toBe(params.owner);
        operated.push(params.method);
        if (params.method === "Page.navigate" && tab) {
          tab.url = params.params.url;
          result = {};
        } else if (params.method === "Accessibility.getFullAXTree") {
          result = {
            nodes: [
              {
                nodeId: "root",
                role: { value: "button" },
                name: { value: "Submit" },
                backendDOMNodeId: 1,
              },
            ],
          };
        } else if (params.method === "DOM.getContentQuads") {
          result = { quads: [[0, 0, 20, 0, 20, 20, 0, 20]] };
        } else {
          result = {};
        }
        break;
      case "closeTab":
        expect(tab?.owner).toBe(params.owner);
        tabs.delete(params.tabId);
        result = null;
        break;
      default:
        throw new Error(`Unexpected browser operation: ${method}`);
    }
    socket.send(JSON.stringify({ id, result }));
  });
  await NodeEvents.EventEmitter.once(socket, "open");
  return { socket, tabs, operated };
}

describe("paired browser tabs", () => {
  const connections: PairedBrowserConnection[] = [];
  function browser(name: "Chrome" | "Opera" | "Firefox", store = pairingStore()) {
    const connection = new PairedBrowserConnection(name, store);
    connections.push(connection);
    return connection;
  }
  afterEach(async () => {
    await Promise.all(connections.splice(0).map((connection) => connection.close()));
  });

  it("uses separate pairings and only operates background tabs allocated to the calling chat", async () => {
    const chrome = browser("Chrome");
    const opera = browser("Opera");
    await Promise.all([chrome.pair(), opera.pair()]);
    const [chromeExtension, operaExtension] = await Promise.all([
      extension(chrome.pairingAddress!),
      extension(opera.pairingAddress!),
    ]);
    const { tabId } = await chrome.invoke("chat-a", {
      type: "open",
      url: "https://example.com/chrome",
    });
    expect(tabId).toBeDefined();
    expect(await opera.invoke("chat-a", { type: "status" })).toMatchObject({ tabs: [] });
    await expect(opera.invoke("chat-a", { type: "close", tabId: tabId! })).rejects.toThrow(
      "does not belong",
    );
    await expect(chrome.invoke("chat-b", { type: "snapshot", tabId: tabId! })).rejects.toThrow(
      "does not belong",
    );
    await expect(chrome.invoke("chat-a", { type: "close", tabId: 100 })).rejects.toThrow(
      "does not belong",
    );

    const openedInOpera = await opera.invoke("chat-b", {
      type: "open",
      url: "https://example.com/opera",
    });
    expect(openedInOpera.tabId).toBe(tabId); // Browser-local IDs can collide.
    const snapshot = await chrome.invoke("chat-a", { type: "snapshot", tabId: tabId! });
    const ref = snapshot.snapshot?.match(/\[([^\]]+)\] button "Submit"/)?.[1];
    expect(ref).toBeDefined();
    await chrome.invoke("chat-a", { type: "click", tabId: tabId!, ref: ref! });
    expect(chromeExtension.operated).toContain("Input.dispatchMouseEvent");
    expect(operaExtension.operated).toEqual(["Page.navigate"]);
    await chrome.invoke("chat-a", {
      type: "navigate",
      tabId: tabId!,
      url: "https://example.com/next",
    });
    await expect(
      chrome.invoke("chat-a", { type: "click", tabId: tabId!, ref: ref! }),
    ).rejects.toThrow("Stale");

    await opera.invoke("chat-b", { type: "close", tabId: tabId! });
    await opera.disconnect();
    expect(opera.status.status).toBe("disabled");
    expect(chrome.status.status).toBe("connected");
    await chrome.invoke("chat-a", { type: "close", tabId: tabId! });
    expect(chromeExtension.tabs.size).toBe(0);
    expect(operaExtension.tabs.size).toBe(0);
  });

  it("uses Firefox extension commands and rejects Chrome origins and foreign tabs", async () => {
    const firefox = browser("Firefox");
    await firefox.pair();
    const rejected = new WebSocket(firefox.pairingAddress!, { origin: extensionOrigin });
    const [error] = await NodeEvents.EventEmitter.once(rejected, "error");
    expect(String(error)).toContain("403");

    const { operated, tabs } = await extension(firefox.pairingAddress!, firefoxOrigin);
    const { tabId } = await firefox.invoke("chat-a", { type: "open", url: "https://example.com/" });
    expect(tabId).toBeDefined();
    await expect(firefox.invoke("chat-b", { type: "status" })).resolves.toMatchObject({ tabs: [] });
    await expect(
      firefox.invoke("chat-b", { type: "click", tabId: tabId!, ref: "field" }),
    ).rejects.toThrow("does not belong");
    await expect(
      firefox.invoke("chat-a", { type: "snapshot", tabId: tabId! }),
    ).resolves.toMatchObject({ snapshot: '[field] textbox "Name"' });
    await firefox.invoke("chat-a", { type: "fill", tabId: tabId!, ref: "field", value: "test" });
    await firefox.invoke("chat-a", { type: "press", tabId: tabId!, key: "Enter" });
    await firefox.invoke("chat-a", { type: "close", tabId: tabId! });
    expect(operated).toEqual(["navigateFirefox", "snapshot", "fill", "keyDown", "keyUp"]);
    expect(tabs.size).toBe(0);
  });

  it("requires an extension origin and valid token, and restores the saved local listener", async () => {
    const store = pairingStore();
    const chrome = browser("Chrome", store);
    await chrome.pair();
    const address = chrome.pairingAddress!;
    const invalidToken = new URL(address);
    invalidToken.searchParams.set("token", "x".repeat(43));
    for (const [url, origin] of [
      [address, "http://localhost"],
      [invalidToken.href, extensionOrigin],
    ]) {
      const socket = new WebSocket(url!, { origin });
      const [error] = await NodeEvents.EventEmitter.once(socket, "error");
      expect(String(error)).toContain("403");
    }

    await chrome.close();
    const restarted = browser("Chrome", store);
    await restarted.restore();
    expect(restarted.pairingAddress).toBe(address);
    await extension(address);
    expect(restarted.status.status).toBe("connected");
    await restarted.disconnect();
    expect(await store.load()).toBeNull();
  });
});
