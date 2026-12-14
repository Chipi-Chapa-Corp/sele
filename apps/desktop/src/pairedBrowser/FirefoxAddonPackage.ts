// oxlint-disable effecttsgo/node-builtin-import -- Package the Firefox WebExtension as an installable .xpi archive.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

export const FIREFOX_ADDON_FILENAME = "sele-firefox-addon.xpi";

export const SHARED_EXTENSION_FILES = [
  "background.js",
  "popup.js",
  "popup.html",
  "popup.css",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "icons/icon-128.png",
] as const;

export const FIREFOX_EXTENSION_ENTRIES: ReadonlyArray<{
  readonly source: string;
  readonly archivePath: string;
}> = [
  { source: "firefox/manifest.json", archivePath: "manifest.json" },
  { source: "firefox/firefox-page.js", archivePath: "firefox-page.js" },
  ...SHARED_EXTENSION_FILES.map((file) => ({ source: file, archivePath: file })),
];

const DOS_TIME_ZERO = 0;
const DOS_DATE_2026_01_01 = ((2026 - 1980) << 9) | (1 << 5) | 1;
const UTF8_FLAG = 0x0800;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntryInput {
  readonly path: string;
  readonly data: Buffer;
}

function buildZipArchive(entries: ReadonlyArray<ZipEntryInput>): Buffer {
  const sorted = [...entries].toSorted((a, b) => a.path.localeCompare(b.path));
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.path, "utf8");
    const checksum = crc32(entry.data);
    const deflated = NodeZlib.deflateRawSync(entry.data, { level: 9 });
    const useDeflate = deflated.length < entry.data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(DOS_TIME_ZERO, 10);
    localHeader.writeUInt16LE(DOS_DATE_2026_01_01, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x0314, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(DOS_TIME_ZERO, 12);
    centralHeader.writeUInt16LE(DOS_DATE_2026_01_01, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0x81a40000, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(sorted.length, 8);
  endRecord.writeUInt16LE(sorted.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endRecord]);
}

export async function packFirefoxAddonBuffer(extensionRoot: string): Promise<Buffer> {
  const entries = await Promise.all(
    FIREFOX_EXTENSION_ENTRIES.map(async ({ source, archivePath }) => ({
      path: archivePath,
      data: await NodeFSP.readFile(NodePath.join(extensionRoot, source)),
    })),
  );
  return buildZipArchive(entries);
}

export async function materializeFirefoxAddonXpi(
  extensionRoot: string,
  targetPath: string,
): Promise<{ readonly path: string; readonly prebuilt: boolean }> {
  const prebuiltPath = NodePath.join(extensionRoot, "firefox", FIREFOX_ADDON_FILENAME);
  let bytes: Buffer;
  let prebuilt = false;
  try {
    bytes = await NodeFSP.readFile(prebuiltPath);
    prebuilt = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    bytes = await packFirefoxAddonBuffer(extensionRoot);
  }

  await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true, mode: 0o700 });
  const temporary = `${targetPath}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.writeFile(temporary, bytes, { mode: 0o644, flag: "wx" });
    await NodeFSP.rename(temporary, targetPath);
  } finally {
    await NodeFSP.rm(temporary, { force: true });
  }
  return { path: targetPath, prebuilt };
}
