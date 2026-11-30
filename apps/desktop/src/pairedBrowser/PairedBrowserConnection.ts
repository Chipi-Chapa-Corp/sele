// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Loopback WebSocket requests own cancellable deadlines outside Effect fibers.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeTimers from "node:timers";
import { WebSocket, WebSocketServer } from "ws";
import {
  PairedBrowserTab,
  type PairedBrowserAction,
  type PairedBrowserResult,
  type PairedBrowserSettingsState,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { BrowserAccessibility } from "./BrowserAccessibility.ts";
import { clickBrowserPoint, pressBrowserKeys, type BrowserCdpCommand } from "./BrowserInput.ts";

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

function navigationUrl(input: string): string {
  if (input === "about:blank") return input;
  const url = URL.parse(input);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP or HTTPS page URL, or about:blank.");
  }
  return url.href;
}

export class PairedBrowserConnection {
  private listener: NodeHttp.Server | undefined;
  private socket: WebSocket | undefined;
  private address: string | undefined;
  private error: string | undefined;
  private lifecycle: Promise<unknown> = Promise.resolve();
  private nextId = 0;
  private readonly documents = new Map<number, BrowserAccessibility>();

  private readonly name: "Chrome" | "Opera" | "Firefox";
  private readonly store: PairingStore;

  constructor(name: "Chrome" | "Opera" | "Firefox", store: PairingStore) {
    this.name = name;
    this.store = store;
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
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.documents.clear();
      for (const settle of this.pending.values()) settle({ error: `${this.name} disconnected.` });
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
        } else if (message.event?.method === "Page.frameNavigated") {
          this.documents.get(message.event.tabId)?.clear();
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
      const timer = NodeTimers.setTimeout(
        () => settle({ error: `${this.name} did not respond.` }),
        20_000,
      );
      this.pending.set(id, settle);
      socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) settle({ error: `${this.name} disconnected.` });
      });
    });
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
    if (action.type === "status") {
      const tabs = await request("getTabs", { owner }).then(decodeTabs);
      return {
        description: `${this.name} is connected. These tabs belong to the current chat.`,
        tabs: tabs
          .filter((tab) => tab.owner === owner)
          .map(({ id, url, title }) => ({ id, url, title })),
      };
    }

    const url = "url" in action ? navigationUrl(action.url) : undefined;
    let tabId: number;
    if (action.type === "open") {
      const tab = await request("createTab", { owner, foreground: false }).then(decodeCreatedTab);
      if (tab.owner !== owner) throw new Error("Browser returned a tab with an unexpected owner.");
      tabId = tab.id;
    } else {
      tabId = action.tabId;
      const tabs = await request("getTabs", { owner }).then(decodeTabs);
      if (!tabs.some((tab) => tab.id === tabId && tab.owner === owner)) {
        throw new Error(`Tab ${tabId} does not belong to this chat in ${this.name}.`);
      }
    }

    const cdp: BrowserCdpCommand = (method, params) =>
      request("executeCdp", { owner, tabId, method, params });
    const firefox = this.name === "Firefox";
    if (url !== undefined) {
      try {
        this.documents.get(tabId)?.clear();
        if (firefox) {
          await request("navigateFirefox", { owner, tabId, url });
        } else {
          const navigation = await cdp<{ errorText?: string }>("Page.navigate", { url });
          if (navigation.errorText) throw new Error(navigation.errorText);
        }
        return { tabId, description: `Navigated ${this.name} tab ${tabId}.` };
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
    if (firefox && action.type !== "close") {
      if (action.type === "press") {
        await pressBrowserKeys((method, params) => {
          const { type: eventType, ...key } = params ?? {};
          return request("operateFirefox", {
            owner,
            tabId,
            action: { ...key, type: method, eventType },
          });
        }, action.key);
      } else {
        const result = await request<{ snapshot?: string }>("operateFirefox", {
          owner,
          tabId,
          action,
        });
        if (action.type === "snapshot" && typeof result?.snapshot !== "string") {
          throw new Error("Firefox did not return a snapshot.");
        }
        return {
          tabId,
          description: `${action.type} completed in Firefox tab ${tabId}.`,
          ...(action.type === "snapshot" ? { snapshot: result.snapshot! } : {}),
        };
      }
      return { tabId, description: `Pressed keys in Firefox tab ${tabId}.` };
    }
    switch (action.type) {
      case "snapshot": {
        await cdp("Page.enable");
        const current = new BrowserAccessibility(cdp, () =>
          NodeCrypto.randomBytes(6).toString("hex"),
        );
        this.documents.set(tabId, current);
        const snapshot = await current.read();
        return { tabId, description: `${this.name} tab ${tabId}.`, snapshot };
      }
      case "click": {
        const document = this.requireDocument(tabId);
        const point = await document.point(action.ref);
        // Navigation, disconnect, and a concurrent snapshot all invalidate the old target.
        if (this.requireDocument(tabId) !== document) {
          throw new Error("Take a new snapshot before using an element reference.");
        }
        document.backendNodeId(action.ref);
        await clickBrowserPoint(cdp, point);
        break;
      }
      case "fill":
        await this.requireDocument(tabId).fill(action.ref, action.value);
        break;
      case "press":
        await pressBrowserKeys(cdp, action.key);
        break;
      case "close":
        await request("closeTab", { owner, tabId });
        this.documents.delete(tabId);
        break;
    }
    return { tabId, description: `${action.type} completed in ${this.name} tab ${tabId}.` };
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
    this.socket?.terminate();
    if (listener) await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}
