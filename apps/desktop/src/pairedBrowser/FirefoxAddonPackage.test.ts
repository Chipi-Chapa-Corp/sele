// oxlint-disable effecttsgo/node-builtin-import -- Verify the packaged Firefox .xpi archive and AMO-compliant background script.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import {
  FIREFOX_ADDON_FILENAME,
  FIREFOX_EXTENSION_ENTRIES,
  materializeFirefoxAddonXpi,
  packFirefoxAddonBuffer,
} from "./FirefoxAddonPackage.ts";

const extensionRoot = NodeURL.fileURLToPath(
  new URL("../../resources/sele-browser-extension", import.meta.url),
);

function parseZipEntries(zip: Buffer): Map<string, Buffer> {
  const eocdOffset = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(eocdOffset).toBeGreaterThan(-1);
  const entryCount = zip.readUInt16LE(eocdOffset + 10);
  const centralOffset = zip.readUInt32LE(eocdOffset + 16);

  const entries = new Map<string, Buffer>();
  let cursor = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    expect(zip.readUInt32LE(cursor)).toBe(0x02014b50);
    const method = zip.readUInt16LE(cursor + 10);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLen = zip.readUInt16LE(cursor + 28);
    const extraLen = zip.readUInt16LE(cursor + 30);
    const commentLen = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");

    expect(zip.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    const content = method === 8 ? NodeZlib.inflateRawSync(raw) : raw;
    expect(content.length).toBe(uncompressedSize);
    entries.set(name, content);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

describe("Firefox add-on (.xpi) package", () => {
  it("packs a valid AMO-compliant .xpi with manifest, icons, and zero eval usage", async () => {
    const xpi = await packFirefoxAddonBuffer(extensionRoot);
    const entries = parseZipEntries(xpi);

    expect([...entries.keys()].toSorted()).toEqual(
      FIREFOX_EXTENSION_ENTRIES.map((entry) => entry.archivePath).toSorted(),
    );

    const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8")) as {
      manifest_version: number;
      icons: Record<string, string>;
      action: { default_icon: Record<string, string> };
      browser_specific_settings: {
        gecko: {
          id: string;
          data_collection_permissions: { required: string[] };
        };
      };
    };
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.browser_specific_settings.gecko.id).toBe("browser-connection@sele.app");
    expect(manifest.browser_specific_settings.gecko.data_collection_permissions).toEqual({
      required: ["none"],
    });
    for (const iconPath of [
      ...Object.values(manifest.icons),
      ...Object.values(manifest.action.default_icon),
    ]) {
      const iconBytes = entries.get(iconPath);
      expect(iconBytes?.readUInt32BE(0)).toBe(0x89504e47);
    }

    for (const script of ["background.js", "firefox-page.js", "popup.js"]) {
      const source = entries.get(script)!.toString("utf8");
      expect(source).not.toMatch(/\beval\s*\(/);
      expect(source).not.toMatch(/\bnew\s+Function\s*\(/);
    }
  });

  it("bundles a Mozilla-signed .xpi and falls back to packing from source when absent", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "sele-xpi-test-"));
    try {
      const sourceCopy = NodePath.join(tempDir, "ext");
      await NodeFSP.cp(extensionRoot, sourceCopy, { recursive: true });
      const target = NodePath.join(tempDir, "out", FIREFOX_ADDON_FILENAME);

      const prebuilt = await materializeFirefoxAddonXpi(sourceCopy, target);
      expect(prebuilt.prebuilt).toBe(true);
      const signedEntries = parseZipEntries(await NodeFSP.readFile(target));
      expect(signedEntries.has("manifest.json")).toBe(true);
      expect(signedEntries.has("META-INF/mozilla.rsa")).toBe(true);

      await NodeFSP.rm(NodePath.join(sourceCopy, "firefox", FIREFOX_ADDON_FILENAME));
      const packed = await materializeFirefoxAddonXpi(sourceCopy, target);
      expect(packed.prebuilt).toBe(false);
      expect(parseZipEntries(await NodeFSP.readFile(target)).has("manifest.json")).toBe(true);
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects evaluateFirefox in the Firefox background script while serving tab actions", async () => {
    const tab = { id: 5, title: "Example", url: "https://example.com/", active: true };
    const event = { addListener: () => {}, removeListener: () => {} };
    const storage = { get: async () => ({}), set: async () => {} };
    const invoke = NodeVM.runInNewContext(
      `${await NodeFSP.readFile(NodePath.join(extensionRoot, "background.js"), "utf8")}\nhandle`,
      {
        URL,
        crypto: globalThis.crypto,
        browser: {
          alarms: { onAlarm: event },
          runtime: {
            getURL: (path: string) =>
              `moz-extension://4dfc482a-832c-41fd-96f2-79c2bbcf4d64/${path}`,
            onStartup: event,
            onInstalled: event,
            onMessage: event,
          },
          storage: { local: storage, session: storage },
          tabs: {
            get: async () => tab,
            query: async () => [tab],
            captureTab: async () => "data:image/png;base64,abc",
            onUpdated: event,
            onRemoved: event,
          },
          scripting: { executeScript: async () => [{ frameId: 0, result: { snapshot: "ok" } }] },
        },
      },
    ) as (method: string, params: Record<string, unknown>) => Promise<unknown>;

    await expect(
      invoke("evaluateFirefox", { owner: "chat-a", tabId: 5, expression: "1 + 1" }),
    ).rejects.toThrow("Unsupported Firefox operation.");

    await expect(invoke("captureFirefox", { owner: "chat-a", tabId: 5 })).resolves.toEqual({
      dataUrl: "data:image/png;base64,abc",
    });
  });

  it("intercepts Firefox file choosers in MAIN world and answers or cancels them without ref", async () => {
    const tab = { id: 7, title: "Upload", url: "https://example.com/upload", active: false };
    const event = { addListener: () => {}, removeListener: () => {} };
    const storage = { get: async () => ({}), set: async () => {} };
    let pending: { id: string; multiple: boolean; accept: string; capturedAt: number } | null =
      null;
    const answered: Array<{ id: string; files: unknown }> = [];
    const context = NodeVM.runInNewContext(
      `${await NodeFSP.readFile(NodePath.join(extensionRoot, "firefox/firefox-page.js"), "utf8")}\n${await NodeFSP.readFile(NodePath.join(extensionRoot, "background.js"), "utf8")}\n({ handle })`,
      {
        URL,
        crypto: globalThis.crypto,
        browser: {
          alarms: { onAlarm: event },
          runtime: {
            getURL: (path: string) =>
              `moz-extension://4dfc482a-832c-41fd-96f2-79c2bbcf4d64/${path}`,
            onStartup: event,
            onInstalled: event,
            onMessage: event,
          },
          storage: { local: storage, session: storage },
          tabs: {
            get: async () => tab,
            query: async () => [tab],
            onUpdated: event,
            onRemoved: event,
          },
          scripting: {
            executeScript: async (details: {
              world?: string;
              func: { name?: string };
              args?: unknown[];
            }) => {
              if (details.world === "MAIN") {
                if (details.func.name === "armFileChooser") return [{ frameId: 0, result: true }];
                if (details.func.name === "readFileChooser") {
                  return [{ frameId: 0, result: pending }];
                }
                if (details.func.name === "answerFileChooser") {
                  const [expectedId, files] = details.args as [string, unknown[]];
                  answered.push({ id: expectedId, files });
                  pending = null;
                  return [{ frameId: 0, result: files.length === 0 ? { cancelled: true } : {} }];
                }
              }
              const [action] = details.args as [{ type: string }];
              if (action.type === "click") {
                pending = { id: "ff-chooser-1", multiple: true, accept: ".png", capturedAt: 100 };
              }
              return [{ frameId: 0, result: {} }];
            },
          },
        },
      },
    ) as { handle: (method: string, params: Record<string, unknown>) => Promise<unknown> };

    const clickResult = await context.handle("operateFirefox", {
      owner: "chat-a",
      tabId: tab.id,
      action: { type: "click", x: 10, y: 10 },
    });
    expect(clickResult).toEqual({ fileChooser: { multiple: true, accept: ".png" } });

    const tabs = await context.handle("getTabs", { owner: "chat-a" });
    expect(tabs).toContainEqual(
      expect.objectContaining({ id: tab.id, fileChooser: { multiple: true, accept: ".png" } }),
    );

    const files = [{ name: "a.png", data: "AQID", mimeType: "image/png" }];
    await context.handle("operateFirefox", {
      owner: "chat-a",
      tabId: tab.id,
      action: { type: "upload", files },
    });
    expect(answered).toEqual([{ id: "ff-chooser-1", files }]);

    await expect(
      context.handle("operateFirefox", {
        owner: "chat-a",
        tabId: tab.id,
        action: { type: "upload", files },
      }),
    ).rejects.toThrow("No file picker is open");
  });

  it("keeps the Firefox MV3 event page alive via a sub-30s alarm and parent API heartbeat", async () => {
    const event = { addListener: () => {}, removeListener: () => {} };
    let currentAlarm: { name: string; periodInMinutes: number } | undefined = {
      name: "sele-reconnect",
      periodInMinutes: 1,
    };
    const alarmGets: string[] = [];
    const alarmCreates: Array<{ name: string; info: { periodInMinutes: number } }> = [];
    const intervals: Array<() => void> = [];
    let heartbeatReady!: () => void;
    const heartbeatInstalled = new Promise<void>((resolve) => {
      heartbeatReady = resolve;
    });
    const sent: string[] = [];

    class FakeWebSocket {
      static readonly OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }
      send(data: string) {
        sent.push(data);
      }
      close() {}
    }

    const ready = NodeVM.runInNewContext(
      `${await NodeFSP.readFile(NodePath.join(extensionRoot, "background.js"), "utf8")}\nready`,
      {
        URL,
        WebSocket: FakeWebSocket,
        crypto: globalThis.crypto,
        setInterval: (fn: () => void) => {
          intervals.push(fn);
          heartbeatReady();
          return intervals.length;
        },
        clearInterval: () => {},
        setTimeout: () => 0,
        clearTimeout: () => {},
        browser: {
          alarms: {
            onAlarm: event,
            get: async (name: string) => {
              alarmGets.push(name);
              return currentAlarm;
            },
            create: async (name: string, info: { periodInMinutes: number }) => {
              alarmCreates.push({ name, info });
              currentAlarm = { name, periodInMinutes: info.periodInMinutes };
            },
          },
          runtime: {
            getURL: (path: string) =>
              `moz-extension://4dfc482a-832c-41fd-96f2-79c2bbcf4d64/${path}`,
            onStartup: event,
            onInstalled: event,
            onMessage: event,
          },
          storage: {
            local: {
              get: async () => ({ selePairingV1: "ws://127.0.0.1:39035/extension?token=abc" }),
              set: async () => {},
            },
            session: { get: async () => ({}), set: async () => {} },
          },
          tabs: { onUpdated: event, onRemoved: event },
        },
      },
    ) as Promise<void>;

    await ready;
    await heartbeatInstalled;

    expect(alarmCreates).toEqual([{ name: "sele-reconnect", info: { periodInMinutes: 0.4 } }]);
    expect(intervals).toHaveLength(1);

    const getsBeforeBeat = alarmGets.length;
    intervals[0]!();
    expect(sent).toContain(JSON.stringify({ method: "ping" }));
    expect(alarmGets.slice(getsBeforeBeat)).toEqual(["sele-reconnect"]);
  });
});
