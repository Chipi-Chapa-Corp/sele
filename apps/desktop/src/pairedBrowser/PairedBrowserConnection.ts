// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Loopback WebSocket requests own cancellable deadlines outside Effect fibers.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import { WebSocket, WebSocketServer } from "ws";
import {
  PairedBrowserTab,
  type PairedBrowserAction,
  type PairedBrowserFileChooser,
  type PairedBrowserResult,
  type PairedBrowserScreenshot,
  type PairedBrowserSettingsState,
} from "@t3tools/contracts/pairedBrowser";
import * as Schema from "effect/Schema";

import {
  BrowserAccessibility,
  cancelFileChooserInBrowser,
  checkWaitConditionInBrowser,
  evaluateInBrowser,
  readFileChooserAccept,
  uploadFilesInBrowser,
  type LocalUploadFile,
} from "./BrowserAccessibility.ts";
import {
  clickBrowserPoint,
  dragBrowserPoints,
  hoverBrowserPoint,
  pressBrowserKeys,
  scrollBrowserPoint,
  typeBrowserText,
  type BrowserCdpCommand,
  type BrowserPoint,
} from "./BrowserInput.ts";

export interface Pairing {
  readonly port: number;
  readonly token: string;
}

export interface PairingStore {
  load(): Promise<Pairing | null>;
  save(pairing: Pairing): Promise<void>;
  clear(): Promise<void>;
}

const decodeTabs = Schema.decodeUnknownSync(
  Schema.Array(
    PairedBrowserTab.mapFields((fields) => ({
      ...fields,
      owner: Schema.optionalKey(Schema.String),
    })),
  ),
);
const decodeCreatedTab = Schema.decodeUnknownSync(
  PairedBrowserTab.mapFields((fields) => ({ ...fields, owner: Schema.String })),
);
const MAX_FIREFOX_UPLOAD_BYTES = 8 * 1024 * 1024;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".cjs": "text/javascript",
  ".css": "text/css",
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".flac": "audio/flac",
  ".gif": "image/gif",
  ".gz": "application/gzip",
  ".htm": "text/html",
  ".html": "text/html",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".jsx": "text/javascript",
  ".m4a": "audio/mp4",
  ".md": "text/markdown",
  ".mjs": "text/javascript",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ogg": "audio/ogg",
  ".otf": "font/otf",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  ".svg": "image/svg+xml",
  ".tar": "application/x-tar",
  ".tsv": "text/tab-separated-values",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".ttf": "font/ttf",
  ".txt": "text/plain",
  ".wasm": "application/wasm",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".zip": "application/zip",
};

function mimeTypeForPath(filePath: string): string {
  return MIME_BY_EXTENSION[NodePath.extname(filePath).toLowerCase()] ?? "";
}

async function inspectLocalUploadFiles(
  paths: ReadonlyArray<string>,
): Promise<Array<LocalUploadFile>> {
  const files: Array<LocalUploadFile> = [];
  for (const path of paths) {
    if (!NodePath.isAbsolute(path)) {
      throw new Error("Upload paths must be absolute.");
    }
    let stat;
    try {
      stat = await NodeFSP.stat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Upload file not found: ${path}`, { cause: error });
      }
      throw new Error(`Unable to read upload file: ${path}`, { cause: error });
    }
    if (!stat.isFile()) {
      throw new Error(`Upload path is not a regular file: ${path}`);
    }
    files.push({
      path,
      name: NodePath.basename(path),
      size: stat.size,
      lastModified: Math.trunc(stat.mtimeMs),
      mimeType: mimeTypeForPath(path),
    });
  }
  return files;
}

async function readFirefoxUploadFiles(localFiles: ReadonlyArray<LocalUploadFile>) {
  const files: Array<{ name: string; data: string; mimeType: string }> = [];
  let remaining = MAX_FIREFOX_UPLOAD_BYTES;
  for (const file of localFiles) {
    if (file.size > remaining) {
      throw new Error("Firefox upload requires regular files totaling at most 8 MiB.");
    }
    const data = await NodeFSP.readFile(file.path);
    if (data.length > remaining) throw new Error("Firefox upload exceeds the 8 MiB limit.");
    files.push({ name: file.name, data: data.toString("base64"), mimeType: file.mimeType });
    remaining -= data.length;
  }
  return files;
}

function withFileChooserNote(
  base: PairedBrowserResult,
  fileChooser: PairedBrowserFileChooser | undefined,
): PairedBrowserResult {
  if (!fileChooser) return base;
  const kind = fileChooser.multiple ? "multiple files" : "single file";
  const acceptNote = fileChooser.accept ? `, accept=${JSON.stringify(fileChooser.accept)}` : "";
  return {
    ...base,
    description: `${base.description} File chooser opened (${kind}${acceptNote}). Call upload with paths to attach files, or paths=[] to cancel.`,
    fileChooser,
  };
}

interface PendingFileChooser {
  readonly backendNodeId: number;
  readonly frameId: string | undefined;
  readonly multiple: boolean;
  accept: string | undefined;
  acceptLoaded: boolean;
}

function navigationUrl(input: string): string {
  if (input === "about:blank") return input;
  const url = URL.parse(input);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP or HTTPS page URL, or about:blank.");
  }
  return url.href;
}

function parsePngDimensions(base64: string): { width: number; height: number } {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47) {
    throw new Error("Browser did not return a valid PNG screenshot.");
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function screenshotFromBase64(base64: string): PairedBrowserScreenshot {
  const cleaned = base64.replace(/^data:image\/png;base64,/, "");
  const { width, height } = parsePngDimensions(cleaned);
  return { mimeType: "image/png", data: cleaned, width, height };
}

async function waitForCondition(
  browser: string,
  timeoutMs: number,
  check: () => Promise<boolean>,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition in ${browser}.`);
    }
    await new Promise<void>((resolve) => NodeTimers.setTimeout(resolve, Math.min(150, remaining)));
  }
}

export class PairedBrowserConnection {
  private listener: NodeHttp.Server | undefined;
  private socket: WebSocket | undefined;
  private address: string | undefined;
  private error: string | undefined;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private nextId = 0;
  private readonly documents = new Map<number, BrowserAccessibility>();
  private readonly fileChoosers = new Map<number, PendingFileChooser>();

  private readonly name: "Chrome" | "Opera" | "Firefox";
  private readonly store: PairingStore;
  private readonly onStatusChange: (() => void) | undefined;

  constructor(
    name: "Chrome" | "Opera" | "Firefox",
    store: PairingStore,
    onStatusChange?: () => void,
  ) {
    this.name = name;
    this.store = store;
    this.onStatusChange = onStatusChange;
  }

  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  get status(): PairedBrowserSettingsState {
    if (this.error !== undefined) return { status: "error", message: this.error };
    if (this.socket?.readyState === WebSocket.OPEN) return { status: "connected" };
    return { status: this.address ? "waiting" : "disabled" };
  }

  get pairingAddress(): string | undefined {
    return this.address;
  }

  restore(): Promise<void> {
    return this.serialize(async () => {
      try {
        const saved = await this.store.load();
        if (saved) await this.listen(saved.port, saved.token);
      } catch (error) {
        this.error = error instanceof Error ? error.message : "Unable to restore browser pairing.";
      }
    });
  }

  pair(): Promise<void> {
    return this.serialize(async () => {
      if (this.listener) return;
      const token = NodeCrypto.randomBytes(32).toString("base64url");
      try {
        const port = await this.listen(0, token);
        await this.store.save({ port, token });
        this.error = undefined;
      } catch (error) {
        await this.stop();
        throw error;
      }
    });
  }

  disconnect(): Promise<void> {
    return this.serialize(async () => {
      await this.stop();
      await this.store.clear();
      this.error = undefined;
    });
  }

  close(): Promise<void> {
    return this.serialize(() => this.stop());
  }

  private serialize(operation: () => Promise<void>): Promise<void> {
    const next = this.lifecycle.then(operation);
    this.lifecycle = next.catch(() => undefined);
    return next;
  }

  private async listen(port: number, token: string): Promise<number> {
    const listener = NodeHttp.createServer((_request, response) => response.writeHead(404).end());
    const ws = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    this.listener = listener;
    listener.on("close", () => ws.close());
    const expected = Buffer.from(token);
    const extensionOrigin =
      this.name === "Firefox"
        ? /^moz-extension:\/\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
        : /^chrome-extension:\/\/[a-p]{32}$/;
    listener.on("upgrade", (request, socket, head) => {
      const url = URL.parse(request.url ?? "/", "http://127.0.0.1");
      const supplied = Buffer.from(url?.searchParams.get("token") ?? "");
      if (
        this.listener !== listener ||
        this.socket ||
        url?.pathname !== "/extension" ||
        !extensionOrigin.test(request.headers.origin ?? "") ||
        supplied.length !== expected.length ||
        !NodeCrypto.timingSafeEqual(supplied, expected)
      ) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      ws.handleUpgrade(request, socket, head, (extension) => this.attach(extension));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(port, "127.0.0.1", () => {
          listener.off("error", reject);
          resolve();
        });
      });
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("Unable to start pairing.");
      this.address = `ws://127.0.0.1:${address.port}/extension?token=${token}`;
      return address.port;
    } catch (error) {
      await this.stop();
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
        throw new Error(
          `The ${this.name} pairing port is in use. Stop the previous connection or pair again.`,
          { cause: error },
        );
      }
      throw new Error(`Unable to start the ${this.name} connection.`, { cause: error });
    }
  }

  private readonly pending = new Map<
    number,
    (reply: { error?: string; result?: unknown }) => void
  >();

  private attach(socket: WebSocket): void {
    this.socket = socket;
    this.onStatusChange?.();
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.documents.clear();
      this.fileChoosers.clear();
      for (const settle of this.pending.values()) settle({ error: `${this.name} disconnected.` });
      this.onStatusChange?.();
    });
    socket.on("message", (raw) => {
      if (this.socket !== socket) return;
      try {
        const message = JSON.parse(raw.toString());
        if (message.method === "ping") {
          socket.send(JSON.stringify({ method: "pong" }));
        } else if (typeof message.id === "number") {
          this.pending.get(message.id)?.(message);
        } else if (message.event?.type === "detach") {
          this.documents.delete(message.event.tabId);
          this.fileChoosers.delete(message.event.tabId);
        } else if (message.event?.type === "fileChooser") {
          if (
            typeof message.event.tabId === "number" &&
            typeof message.event.backendNodeId === "number"
          ) {
            this.fileChoosers.set(message.event.tabId, {
              backendNodeId: message.event.backendNodeId,
              frameId:
                typeof message.event.frameId === "string" ? message.event.frameId : undefined,
              multiple: message.event.multiple === true,
              accept: undefined,
              acceptLoaded: false,
            });
          }
        } else if (message.event?.method === "Page.frameNavigated") {
          this.documents.get(message.event.tabId)?.clear();
          const chooser = this.fileChoosers.get(message.event.tabId);
          if (
            chooser &&
            (message.event.isTopFrame !== false || message.event.frameId === chooser.frameId)
          ) {
            this.fileChoosers.delete(message.event.tabId);
          }
        }
      } catch {
        socket.terminate();
      }
    });
  }

  private request<T>(
    socket: WebSocket,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`${this.name} is disconnected.`));
    }
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const settle = (reply: { error?: string; result?: unknown }) => {
        NodeTimers.clearTimeout(timer);
        this.pending.delete(id);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result as T);
      };
      const operation = method === "executeCdp" ? String(params.method) : method;
      const timer = NodeTimers.setTimeout(
        () => settle({ error: `${this.name} did not respond to ${operation}.` }),
        25_000,
      );
      this.pending.set(id, settle);
      socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) settle({ error: `${this.name} disconnected.` });
      });
    });
  }

  private async resolvePoint(
    tabId: number,
    ref: string | undefined,
    x: number | undefined,
    y: number | undefined,
  ): Promise<BrowserPoint> {
    if (ref !== undefined) {
      const document = this.requireDocument(tabId);
      const point = await document.point(ref);
      if (this.requireDocument(tabId) !== document) {
        throw new Error("Take a new snapshot before using an element reference.");
      }
      document.backendNodeId(ref);
      return point;
    }
    if (x !== undefined && y !== undefined) {
      return [x, y];
    }
    throw new Error("Provide either ref or x and y coordinates.");
  }

  async invoke(owner: string, action: PairedBrowserAction): Promise<PairedBrowserResult> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      const description = this.error ?? `Connect ${this.name} in Settings → Browser → Browsing.`;
      if (action.type === "status") return { description };
      throw new Error(description);
    }

    const request = <T>(method: string, params?: Record<string, unknown>) =>
      this.request<T>(socket, method, params);
    const listAccessibleTabs = async () => {
      const tabs = await request("getTabs", { owner }).then(decodeTabs);
      return tabs.filter((tab) => tab.owner === undefined || tab.owner === owner);
    };

    if (action.type === "status") {
      const tabs = await listAccessibleTabs();
      return {
        description: `${this.name} is connected. Tabs marked owned=true were opened by this chat; other tabs are open in the user's browser.`,
        tabs: tabs.map(({ id, url, title, active, dialog, fileChooser, owner: tabOwner }) => {
          const pendingChooser = this.fileChoosers.get(id);
          const reportedChooser: PairedBrowserFileChooser | undefined =
            fileChooser ??
            (pendingChooser
              ? {
                  multiple: pendingChooser.multiple,
                  ...(pendingChooser.accept ? { accept: pendingChooser.accept } : {}),
                }
              : undefined);
          return {
            id,
            url,
            title,
            ...(active !== undefined ? { active } : {}),
            ...(dialog !== undefined ? { dialog } : {}),
            ...(reportedChooser !== undefined ? { fileChooser: reportedChooser } : {}),
            owned: tabOwner === owner,
          };
        }),
      };
    }

    const requireTab = async (tabId: number) => {
      const tabs = await listAccessibleTabs();
      const tab = tabs.find((tab) => tab.id === tabId);
      if (!tab) {
        throw new Error(`Tab ${tabId} is not accessible to this chat in ${this.name}.`);
      }
      return tab;
    };
    const cdpFor =
      (tabId: number): BrowserCdpCommand =>
      (method, params) =>
        request("executeCdp", { owner, tabId, method, params });
    const firefox = this.name === "Firefox";

    if (action.type === "open" || action.type === "navigate") {
      const url = navigationUrl(action.url);
      const tab =
        action.type === "open"
          ? await request("createTab", { owner, foreground: action.foreground === true }).then(
              decodeCreatedTab,
            )
          : await requireTab(action.tabId);
      if (action.type === "open" && tab.owner !== owner) {
        throw new Error("Browser returned a tab with an unexpected owner.");
      }
      const tabId = tab.id;
      try {
        this.documents.get(tabId)?.clear();
        this.fileChoosers.delete(tabId);
        if (firefox) {
          await request("navigateFirefox", { owner, tabId, url });
        } else {
          const navigation = await cdpFor(tabId)<{ errorText?: string }>("Page.navigate", { url });
          if (navigation.errorText) throw new Error(navigation.errorText);
        }
        return { tabId, url, description: `Navigated ${this.name} tab ${tabId}.` };
      } catch (error) {
        // A failed open must not strand a new tab whose ID was never returned.
        if (action.type === "open") {
          try {
            await request("closeTab", { owner, tabId });
          } catch (cleanupError) {
            throw new Error(
              `Navigation and cleanup failed in ${this.name} tab ${tabId}. Use status to find the tab after reconnecting.`,
              { cause: cleanupError },
            );
          }
        }
        throw error;
      }
    }

    const { tabId } = action;
    let uploadFiles: Array<LocalUploadFile> | undefined;
    if (action.type === "upload") {
      if (action.ref !== undefined && action.selector !== undefined) {
        throw new Error("Provide either ref or selector, not both.");
      }
      uploadFiles = await inspectLocalUploadFiles(action.paths);
    }
    const targetTab = await requireTab(tabId);

    if (action.type === "activate") {
      const activated = await request<{ url?: string; title?: string }>("activateTab", {
        owner,
        tabId,
      });
      return {
        tabId,
        description: `Activated ${this.name} tab ${tabId}.`,
        ...(activated?.url ? { url: activated.url } : {}),
        ...(activated?.title ? { title: activated.title } : {}),
      };
    }

    if (action.type === "close") {
      if (targetTab.owner !== owner) {
        throw new Error(`Tab ${tabId} does not belong to this chat in ${this.name}.`);
      }
      await request("closeTab", { owner, tabId });
      this.documents.delete(tabId);
      this.fileChoosers.delete(tabId);
      return { tabId, description: `Closed ${this.name} tab ${tabId}.` };
    }

    if (firefox) {
      return this.invokeFirefox(request, owner, tabId, targetTab, action, uploadFiles);
    }

    const cdp = cdpFor(tabId);
    const chooserBefore = this.fileChoosers.get(tabId);
    const withNewFileChooser = async (base: PairedBrowserResult): Promise<PairedBrowserResult> => {
      const chooserAfter = this.fileChoosers.get(tabId);
      if (!chooserAfter || chooserAfter === chooserBefore) return base;
      if (!chooserAfter.acceptLoaded) {
        chooserAfter.accept = await readFileChooserAccept(cdp, chooserAfter.backendNodeId);
        chooserAfter.acceptLoaded = true;
      }
      const fileChooser: PairedBrowserFileChooser = {
        multiple: chooserAfter.multiple,
        ...(chooserAfter.accept ? { accept: chooserAfter.accept } : {}),
      };
      return withFileChooserNote(base, fileChooser);
    };
    switch (action.type) {
      case "snapshot": {
        await cdp("Page.enable");
        const current = new BrowserAccessibility(cdp, () =>
          NodeCrypto.randomBytes(6).toString("hex"),
        );
        this.documents.set(tabId, current);
        const snapshot = await current.read();
        let screenshot: PairedBrowserScreenshot | undefined;
        let viewport: PairedBrowserResult["viewport"];
        if (action.includeImage === true || action.save === true) {
          const captured = await cdp<{ data?: string }>("Page.captureScreenshot", {
            format: "png",
          });
          if (typeof captured?.data !== "string" || captured.data.length === 0) {
            throw new Error(`${this.name} did not return PNG screenshot pixels.`);
          }
          screenshot = screenshotFromBase64(captured.data);
          const metrics = await cdp<{
            cssVisualViewport?: { clientWidth: number; clientHeight: number };
          }>("Page.getLayoutMetrics");
          if (metrics?.cssVisualViewport) {
            viewport = {
              width: Math.round(metrics.cssVisualViewport.clientWidth),
              height: Math.round(metrics.cssVisualViewport.clientHeight),
            };
          }
        }
        return {
          tabId,
          url: targetTab.url,
          title: targetTab.title,
          description: `${this.name} tab ${tabId}.`,
          snapshot,
          ...(screenshot ? { screenshot } : {}),
          ...(viewport ? { viewport } : {}),
        };
      }
      case "click": {
        const point = await this.resolvePoint(tabId, action.ref, action.x, action.y);
        await clickBrowserPoint(cdp, point, action.button ?? "left", action.clickCount ?? 1);
        break;
      }
      case "hover": {
        const point = await this.resolvePoint(tabId, action.ref, action.x, action.y);
        await hoverBrowserPoint(cdp, point);
        break;
      }
      case "fill":
        await this.requireDocument(tabId).fill(action.ref, action.value);
        break;
      case "type": {
        if (action.ref !== undefined) {
          await this.requireDocument(tabId).focusForType(action.ref, action.clear === true);
        }
        await typeBrowserText(cdp, action.text);
        break;
      }
      case "select":
        await this.requireDocument(tabId).select(action.ref, action.values);
        break;
      case "upload": {
        const files = uploadFiles!;
        const readFile = (filePath: string) => NodeFSP.readFile(filePath);
        if (action.ref === undefined && action.selector === undefined) {
          const chooser = this.fileChoosers.get(tabId);
          if (!chooser) {
            throw new Error(
              `No file picker is open in ${this.name} tab ${tabId}. Click the page's upload button first, or pass ref or selector for an <input type="file">.`,
            );
          }
          if (files.length === 0) {
            await cancelFileChooserInBrowser(cdp, chooser.backendNodeId);
            this.fileChoosers.delete(tabId);
            return { tabId, description: `Cancelled file chooser in ${this.name} tab ${tabId}.` };
          }
          if (files.length > 1 && !chooser.multiple) {
            throw new Error("This file picker accepts one file.");
          }
          try {
            await uploadFilesInBrowser(
              cdp,
              { kind: "backendNodeId", backendNodeId: chooser.backendNodeId },
              files,
              readFile,
            );
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.includes("file picker is no longer active")
            ) {
              this.fileChoosers.delete(tabId);
            }
            throw error;
          }
          this.fileChoosers.delete(tabId);
          break;
        }
        if (action.selector !== undefined) {
          await uploadFilesInBrowser(
            cdp,
            { kind: "selector", selector: action.selector },
            files,
            readFile,
          );
        } else {
          await uploadFilesInBrowser(
            cdp,
            { kind: "ref", backendNodeId: this.requireDocument(tabId).backendNodeId(action.ref!) },
            files,
            readFile,
          );
        }
        break;
      }
      case "resize":
        if (action.width === undefined && action.height === undefined) {
          await cdp("Emulation.clearDeviceMetricsOverride");
        } else if (action.width !== undefined && action.height !== undefined) {
          await cdp("Emulation.setDeviceMetricsOverride", {
            width: action.width,
            height: action.height,
            mobile: false,
            deviceScaleFactor: 0,
          });
        } else {
          throw new Error("Provide both viewport width and height, or omit both to reset.");
        }
        break;
      case "set_appearance":
        await cdp("Emulation.setEmulatedMedia", {
          features:
            action.colorScheme === "system"
              ? []
              : [{ name: "prefers-color-scheme", value: action.colorScheme }],
        });
        break;
      case "diagnostics": {
        const value = await request("getDiagnostics", { owner, tabId });
        return { tabId, description: `${this.name} tab ${tabId} diagnostics.`, value };
      }
      case "scroll": {
        const point: BrowserPoint =
          action.ref !== undefined || (action.x !== undefined && action.y !== undefined)
            ? await this.resolvePoint(tabId, action.ref, action.x, action.y)
            : [100, 100];
        await scrollBrowserPoint(cdp, point, action.deltaX ?? 0, action.deltaY ?? 0);
        break;
      }
      case "drag": {
        const from = await this.resolvePoint(tabId, action.sourceRef, action.fromX, action.fromY);
        const to = await this.resolvePoint(tabId, action.targetRef, action.toX, action.toY);
        await dragBrowserPoints(cdp, from, to);
        break;
      }
      case "press":
        await pressBrowserKeys(cdp, action.key);
        break;
      case "evaluate": {
        const value = await evaluateInBrowser(cdp, action.expression);
        return withNewFileChooser({
          tabId,
          description: `Evaluated script in ${this.name} tab ${tabId}.`,
          value,
        });
      }
      case "wait_for": {
        await waitForCondition(this.name, action.timeoutMs ?? 15_000, () =>
          checkWaitConditionInBrowser(cdp, action),
        );
        break;
      }
      case "dialog":
        await cdp("Page.handleJavaScriptDialog", {
          accept: action.accept,
          ...(action.promptText !== undefined ? { promptText: action.promptText } : {}),
        });
        break;
    }
    return withNewFileChooser({
      tabId,
      description: `${action.type} completed in ${this.name} tab ${tabId}.`,
    });
  }

  private async invokeFirefox(
    request: <T>(method: string, params?: Record<string, unknown>) => Promise<T>,
    owner: string,
    tabId: number,
    targetTab: { url: string; title: string },
    action: Exclude<
      PairedBrowserAction,
      { type: "status" | "open" | "navigate" | "activate" | "close" }
    >,
    uploadFiles?: ReadonlyArray<LocalUploadFile>,
  ): Promise<PairedBrowserResult> {
    if (action.type === "dialog") {
      throw new Error(
        "Firefox WebExtensions cannot dismiss native JavaScript alert/confirm/prompt dialogs automatically.",
      );
    }
    if (action.type === "resize" || action.type === "set_appearance") {
      throw new Error(
        "Firefox extensions cannot emulate a viewport or color scheme for one tab. Use the built-in browser for this.",
      );
    }
    if (action.type === "evaluate") {
      throw new Error(
        "Firefox add-ons cannot evaluate arbitrary JavaScript expressions. Use snapshot, click, fill, type, or the built-in browser instead.",
      );
    }
    if (action.type === "wait_for") {
      await waitForCondition(this.name, action.timeoutMs ?? 15_000, async () => {
        const result = await request<{ matched?: boolean }>("operateFirefox", {
          owner,
          tabId,
          action: { ...action, type: "wait_check" },
        });
        return result?.matched === true;
      });
      return { tabId, description: `wait_for completed in Firefox tab ${tabId}.` };
    }
    if (action.type === "press") {
      let openedChooser: PairedBrowserFileChooser | undefined;
      await pressBrowserKeys(async (method, params) => {
        const { type: eventType, ...key } = params ?? {};
        const step = await request<{ fileChooser?: PairedBrowserFileChooser }>("operateFirefox", {
          owner,
          tabId,
          action: { ...key, type: method, eventType },
        });
        if (step?.fileChooser) openedChooser = step.fileChooser;
        return (step ?? {}) as never;
      }, action.key);
      return withFileChooserNote(
        { tabId, description: `Pressed keys in Firefox tab ${tabId}.` },
        openedChooser,
      );
    }
    let pageAction: Record<string, unknown> = action;
    if (action.type === "upload") {
      pageAction = {
        type: "upload",
        ...(action.ref !== undefined ? { ref: action.ref } : {}),
        ...(action.selector !== undefined ? { selector: action.selector } : {}),
        files: await readFirefoxUploadFiles(uploadFiles!),
      };
    }
    const result = await request<{
      snapshot?: string;
      url?: string;
      title?: string;
      viewport?: PairedBrowserResult["viewport"];
      value?: unknown;
      fileChooser?: PairedBrowserFileChooser;
      cancelled?: boolean;
    }>("operateFirefox", { owner, tabId, action: pageAction });
    if (action.type === "snapshot") {
      if (typeof result?.snapshot !== "string") {
        throw new Error("Firefox did not return a snapshot.");
      }
      let screenshot: PairedBrowserScreenshot | undefined;
      if (action.includeImage === true || action.save === true) {
        const captured = await request<{ dataUrl?: string }>("captureFirefox", { owner, tabId });
        if (typeof captured?.dataUrl !== "string" || captured.dataUrl.length === 0) {
          throw new Error("Firefox did not return PNG screenshot pixels.");
        }
        screenshot = screenshotFromBase64(captured.dataUrl);
      }
      return {
        tabId,
        url: result.url ?? targetTab.url,
        title: result.title ?? targetTab.title,
        description: `Firefox tab ${tabId}.`,
        snapshot: result.snapshot,
        ...(screenshot ? { screenshot } : {}),
        ...(screenshot && result.viewport ? { viewport: result.viewport } : {}),
      };
    }
    if (action.type === "diagnostics") {
      return { tabId, description: `Firefox tab ${tabId} network timings.`, value: result.value };
    }
    if (action.type === "upload" && result?.cancelled === true) {
      return { tabId, description: `Cancelled file chooser in Firefox tab ${tabId}.` };
    }
    return withFileChooserNote(
      { tabId, description: `${action.type} completed in Firefox tab ${tabId}.` },
      result?.fileChooser,
    );
  }

  private requireDocument(tabId: number): BrowserAccessibility {
    const document = this.documents.get(tabId);
    if (!document)
      throw new Error("Take a snapshot of this tab before using an element reference.");
    return document;
  }

  private async stop(): Promise<void> {
    const listener = this.listener;
    this.listener = undefined;
    this.address = undefined;
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      socket.terminate();
      this.onStatusChange?.();
    }
    if (listener) await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}
