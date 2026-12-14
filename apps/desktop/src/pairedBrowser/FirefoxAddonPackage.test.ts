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
});
