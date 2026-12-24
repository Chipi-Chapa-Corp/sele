// oxlint-disable effecttsgo/node-builtin-import -- Create temporary upload fixtures on disk for connection tests.
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";
import { PairedBrowserConnection, type Pairing } from "./PairedBrowserConnection.ts";

const extensionOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const firefoxOrigin = "moz-extension://4dfc482a-832c-41fd-96f2-79c2bbcf4d64";

// Minimal valid 2x3 PNG header + chunk bytes for dimension parsing tests.
const SAMPLE_PNG_BASE64 = (() => {
  const bytes = Buffer.alloc(24);
  bytes.writeUInt32BE(0x89504e47, 0);
  bytes.writeUInt32BE(0x0d0a1a0a, 4);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(2, 16);
  bytes.writeUInt32BE(3, 20);
  return bytes.toString("base64");
})();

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
  const tabs = new Map<
    number,
    { id: number; url: string; title: string; active?: boolean; owner?: string }
  >();
  tabs.set(100, {
    id: 100,
    url: "https://example.com/personal",
    title: "Personal",
    active: true,
  });
  let nextId = 0;
  const operated: string[] = [];
  socket.on("message", (data) => {
    const { id, method, params } = JSON.parse(data.toString());
    const tab = tabs.get(params.tabId);
    let result: unknown;
    switch (method) {
      case "createTab": {
        expect(params.foreground).toBe(false);
        const newTab = {
          id: ++nextId,
          url: "about:blank",
          title: "Test",
          active: false,
          owner: params.owner,
        };
        tabs.set(newTab.id, newTab);
        result = newTab;
        break;
      }
      case "getTabs":
        result = [...tabs.values()];
        break;
      case "activateTab":
        expect(tab?.owner === undefined || tab.owner === params.owner).toBe(true);
        operated.push("activateTab");
        result = { url: tab?.url ?? "", title: tab?.title ?? "" };
        break;
      case "navigateFirefox":
        expect(tab?.owner === undefined || tab.owner === params.owner).toBe(true);
        tab!.url = params.url;
        operated.push(method);
        result = {};
        break;
      case "captureFirefox":
        expect(tab?.owner === undefined || tab.owner === params.owner).toBe(true);
        operated.push(method);
        result = { dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}` };
        break;
      case "operateFirefox":
        expect(tab?.owner === undefined || tab.owner === params.owner).toBe(true);
        operated.push(params.action.eventType ?? params.action.type);
        result =
          params.action.type === "snapshot"
            ? { snapshot: '[field] textbox "Name"', url: tab?.url ?? "", title: tab?.title ?? "" }
            : params.action.type === "wait_check"
              ? { matched: true, url: tab?.url ?? "" }
              : {};
        break;
      case "executeCdp":
        expect(tab?.owner === undefined || tab.owner === params.owner).toBe(true);
        operated.push(params.method);
        if (params.method === "Page.navigate" && tab) {
          tab.url = params.params.url;
          result = {};
        } else if (params.method === "Page.captureScreenshot") {
          result = { data: SAMPLE_PNG_BASE64 };
        } else if (params.method === "Runtime.evaluate") {
          result = { result: { value: params.params.expression.includes("cond") ? true : "ok" } };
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

  it("lists user tabs and chat tabs, isolates foreign chats, and supports full browser actions", async () => {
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
    expect(await opera.invoke("chat-a", { type: "status" })).toMatchObject({
      tabs: [
        {
          id: 100,
          url: "https://example.com/personal",
          title: "Personal",
          active: true,
          owned: false,
        },
      ],
    });
    await expect(opera.invoke("chat-a", { type: "close", tabId: tabId! })).rejects.toThrow(
      "not accessible",
    );
    await expect(chrome.invoke("chat-b", { type: "snapshot", tabId: tabId! })).rejects.toThrow(
      "not accessible",
    );
    await expect(chrome.invoke("chat-a", { type: "close", tabId: 100 })).rejects.toThrow(
      "does not belong",
    );

    // Existing user tab (id 100) can be inspected with screenshot and interacted with.
    const userTabShot = await chrome.invoke("chat-a", {
      type: "snapshot",
      tabId: 100,
      includeImage: true,
    });
    expect(userTabShot.screenshot).toEqual({
      mimeType: "image/png",
      data: SAMPLE_PNG_BASE64,
      width: 2,
      height: 3,
    });
    await chrome.invoke("chat-a", { type: "hover", tabId: 100, x: 10, y: 10 });
    await chrome.invoke("chat-a", { type: "scroll", tabId: 100, deltaY: 200 });
    await chrome.invoke("chat-a", { type: "type", tabId: 100, text: "hello" });
    await chrome.invoke("chat-a", {
      type: "drag",
      tabId: 100,
      fromX: 5,
      fromY: 5,
      toX: 50,
      toY: 50,
    });
    expect(
      await chrome.invoke("chat-a", { type: "evaluate", tabId: 100, expression: "1 + 1" }),
    ).toMatchObject({ value: "ok" });
    await chrome.invoke("chat-a", { type: "wait_for", tabId: 100, text: "Ready", timeoutMs: 500 });
    await chrome.invoke("chat-a", { type: "dialog", tabId: 100, accept: true });
    await chrome.invoke("chat-a", { type: "activate", tabId: 100 });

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
    expect(chromeExtension.operated).toContain("Page.captureScreenshot");
    expect(chromeExtension.operated).toContain("Page.handleJavaScriptDialog");
    expect(chromeExtension.operated).toContain("Input.insertText");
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
    expect(chromeExtension.tabs.has(tabId!)).toBe(false);
    expect(operaExtension.tabs.has(tabId!)).toBe(false);
  });

  it("supports Firefox snapshots with screenshots, wait_for, rejects evaluate, and isolates foreign chats", async () => {
    const firefox = browser("Firefox");
    await firefox.pair();
    const rejected = new WebSocket(firefox.pairingAddress!, { origin: extensionOrigin });
    const [error] = await NodeEvents.EventEmitter.once(rejected, "error");
    expect(String(error)).toContain("403");

    const { operated, tabs } = await extension(firefox.pairingAddress!, firefoxOrigin);
    const { tabId } = await firefox.invoke("chat-a", { type: "open", url: "https://example.com/" });
    expect(tabId).toBeDefined();
    await expect(firefox.invoke("chat-b", { type: "status" })).resolves.toMatchObject({
      tabs: [
        {
          id: 100,
          url: "https://example.com/personal",
          title: "Personal",
          active: true,
          owned: false,
        },
      ],
    });
    await expect(
      firefox.invoke("chat-b", { type: "click", tabId: tabId!, ref: "field" }),
    ).rejects.toThrow("not accessible");
    await expect(
      firefox.invoke("chat-a", { type: "snapshot", tabId: tabId!, includeImage: true }),
    ).resolves.toMatchObject({
      snapshot: '[field] textbox "Name"',
      screenshot: { mimeType: "image/png", data: SAMPLE_PNG_BASE64, width: 2, height: 3 },
    });
    await firefox.invoke("chat-a", { type: "fill", tabId: tabId!, ref: "field", value: "test" });
    await firefox.invoke("chat-a", { type: "hover", tabId: tabId!, x: 10, y: 20 });
    await firefox.invoke("chat-a", { type: "scroll", tabId: tabId!, deltaY: 120 });
    await firefox.invoke("chat-a", { type: "type", tabId: tabId!, text: "abc" });
    await expect(
      firefox.invoke("chat-a", { type: "evaluate", tabId: tabId!, expression: "40 + 2" }),
    ).rejects.toThrow("Firefox add-ons cannot evaluate arbitrary JavaScript");
    await firefox.invoke("chat-a", { type: "wait_for", tabId: tabId!, text: "ok", timeoutMs: 500 });
    await firefox.invoke("chat-a", { type: "press", tabId: tabId!, key: "Enter" });
    await firefox.invoke("chat-a", { type: "close", tabId: tabId! });
    expect(operated).toEqual([
      "navigateFirefox",
      "snapshot",
      "captureFirefox",
      "fill",
      "hover",
      "scroll",
      "type",
      "wait_check",
      "keyDown",
      "keyUp",
    ]);
    expect(tabs.has(tabId!)).toBe(false);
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

  it("handles intercepted Chromium file choosers, sandbox DataTransfer fallback, and Firefox selector uploads", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sele-upload-unit-"));
    const fileA = NodePath.join(tempDir, "photo.png");
    const fileB = NodePath.join(tempDir, "notes.txt");
    await NodeFSP.writeFile(fileA, Buffer.from([1, 2, 3, 4]));
    await NodeFSP.writeFile(fileB, "hello");

    try {
      const chrome = browser("Chrome");
      await chrome.pair();
      const socket = new WebSocket(chrome.pairingAddress!, { origin: extensionOrigin });
      let sandboxed = false;
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      let nextObject = 0;

      socket.on("message", (raw) => {
        const { id, method, params } = JSON.parse(raw.toString());
        let result: unknown = {};
        if (method === "createTab") {
          result = {
            id: 1,
            url: "https://example.com/",
            title: "Upload",
            active: false,
            owner: params.owner,
          };
        } else if (method === "getTabs") {
          result = [
            { id: 1, url: "https://example.com/", title: "Upload", active: false, owner: "chat-a" },
          ];
        } else if (method === "executeCdp") {
          calls.push({ method: params.method, params: params.params ?? {} });
          if (
            params.method === "Input.dispatchMouseEvent" &&
            params.params?.type === "mouseReleased"
          ) {
            socket.send(
              JSON.stringify({
                event: {
                  type: "fileChooser",
                  tabId: 1,
                  frameId: "main",
                  multiple: false,
                  backendNodeId: 42,
                },
              }),
            );
          } else if (params.method === "DOM.resolveNode") {
            result = { object: { objectId: `obj-${++nextObject}` } };
          } else if (params.method === "Runtime.evaluate") {
            result = { result: { objectId: `obj-${++nextObject}` } };
          } else if (params.method === "Runtime.callFunctionOn") {
            const fn = String(params.params?.functionDeclaration ?? "");
            if (fn.includes("this.accept")) {
              result = { result: { value: "image/png" } };
            } else if (fn.includes("isFileInput")) {
              result = {
                result: {
                  value: { isFileInput: true, disabled: false, multiple: false, isConnected: true },
                },
              };
            } else if (fn.includes("expectedSizes")) {
              result = { result: { value: !sandboxed } };
            } else if (fn.includes("DataTransfer") || fn === "function() { return []; }") {
              result = { result: { objectId: `obj-${++nextObject}` } };
            } else {
              result = { result: { value: undefined } };
            }
          }
        }
        socket.send(JSON.stringify({ id, result }));
      });
      await NodeEvents.EventEmitter.once(socket, "open");

      const { tabId } = await chrome.invoke("chat-a", {
        type: "open",
        url: "https://example.com/",
      });
      const clicked = await chrome.invoke("chat-a", { type: "click", tabId: tabId!, x: 10, y: 10 });
      expect(clicked.fileChooser).toEqual({ multiple: false, accept: "image/png" });
      expect(clicked.description).toContain("File chooser opened");

      const statusWithChooser = await chrome.invoke("chat-a", { type: "status" });
      expect(statusWithChooser.tabs?.[0]?.fileChooser).toEqual({
        multiple: false,
        accept: "image/png",
      });

      // Single-file chooser rejects 2 files without dropping the pending chooser.
      await expect(
        chrome.invoke("chat-a", { type: "upload", tabId: tabId!, paths: [fileA, fileB] }),
      ).rejects.toThrow("one file");
      await expect(
        chrome.invoke("chat-a", {
          type: "upload",
          tabId: tabId!,
          paths: [NodePath.join(tempDir, "missing.png")],
        }),
      ).rejects.toThrow("not found");

      // Sandboxed Chrome (probe returns false) falls back to DataTransfer with bytes + MIME type.
      sandboxed = true;
      await chrome.invoke("chat-a", { type: "upload", tabId: tabId!, paths: [fileA] });
      expect(
        calls.some(
          (call) =>
            call.method === "Runtime.callFunctionOn" &&
            String(call.params.functionDeclaration ?? "").includes("new File(") &&
            (call.params.arguments as Array<{ value?: unknown }> | undefined)?.some(
              (arg) => arg.value === "image/png",
            ),
        ),
      ).toBe(true);

      // Chooser is cleared after successful upload.
      await expect(
        chrome.invoke("chat-a", { type: "upload", tabId: tabId!, paths: [fileA] }),
      ).rejects.toThrow("No file picker is open");

      // Direct selector upload uses native DOM.setFileInputFiles when browser can read the file.
      sandboxed = false;
      await chrome.invoke("chat-a", {
        type: "upload",
        tabId: tabId!,
        selector: "#avatar",
        paths: [fileA],
      });
      expect(
        calls.some(
          (call) =>
            call.method === "DOM.setFileInputFiles" &&
            Array.isArray(call.params.files) &&
            call.params.files[0] === fileA,
        ),
      ).toBe(true);

      // Firefox click returns fileChooser and upload answers it without ref, plus selector upload works.
      const firefox = browser("Firefox");
      await firefox.pair();
      const ffSocket = new WebSocket(firefox.pairingAddress!, { origin: firefoxOrigin });
      const ffActions: Array<Record<string, unknown>> = [];
      ffSocket.on("message", (raw) => {
        const { id, method, params } = JSON.parse(raw.toString());
        let result: unknown = {};
        if (method === "createTab") {
          result = {
            id: 2,
            url: "https://example.com/",
            title: "Upload",
            active: false,
            owner: params.owner,
          };
        } else if (method === "getTabs") {
          result = [
            { id: 2, url: "https://example.com/", title: "Upload", active: false, owner: "chat-a" },
          ];
        } else if (method === "operateFirefox") {
          ffActions.push(params.action);
          if (params.action.type === "click") {
            result = { fileChooser: { multiple: true, accept: ".png" } };
          } else if (params.action.type === "upload" && params.action.files.length === 0) {
            result = { cancelled: true };
          }
        }
        ffSocket.send(JSON.stringify({ id, result }));
      });
      await NodeEvents.EventEmitter.once(ffSocket, "open");
      const ffTab = await firefox.invoke("chat-a", { type: "open", url: "https://example.com/" });
      const ffClicked = await firefox.invoke("chat-a", {
        type: "click",
        tabId: ffTab.tabId!,
        x: 5,
        y: 5,
      });
      expect(ffClicked.fileChooser).toEqual({ multiple: true, accept: ".png" });
      expect(ffClicked.description).toContain("File chooser opened");
      await firefox.invoke("chat-a", {
        type: "upload",
        tabId: ffTab.tabId!,
        paths: [fileA],
      });
      const ffCancelled = await firefox.invoke("chat-a", {
        type: "upload",
        tabId: ffTab.tabId!,
        paths: [],
      });
      expect(ffCancelled.description).toContain("Cancelled file chooser");
      await firefox.invoke("chat-a", {
        type: "upload",
        tabId: ffTab.tabId!,
        selector: "#hidden-upload",
        paths: [fileA],
      });
      expect(ffActions.slice(1)).toEqual([
        {
          type: "upload",
          files: [
            {
              name: "photo.png",
              data: Buffer.from([1, 2, 3, 4]).toString("base64"),
              mimeType: "image/png",
            },
          ],
        },
        {
          type: "upload",
          files: [],
        },
        {
          type: "upload",
          selector: "#hidden-upload",
          files: [
            {
              name: "photo.png",
              data: Buffer.from([1, 2, 3, 4]).toString("base64"),
              mimeType: "image/png",
            },
          ],
        },
      ]);
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  });
});
