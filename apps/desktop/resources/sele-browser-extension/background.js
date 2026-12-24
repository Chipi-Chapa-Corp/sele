const firefox = globalThis.browser?.runtime?.getURL("")?.startsWith("moz-extension:") === true;
const chrome = firefox ? globalThis.browser : globalThis.chrome;
let socket = null;
let generation = 0;
let heartbeat = null;
let pairingEndpoint = null;
let reconnectTimer = null;
let sharingEpoch = crypto.randomUUID();
const shared = new Set();
const blocked = new Set();
const tabOwners = new Map();
const attached = new Set();
const dialogs = new Map();
const diagnostics = new Map();
const popupLeases = new Map();
const popupTabs = new Map();
let popupWork = Promise.resolve();
let connectionError = "";
const PAIRING_KEY = "selePairingV1";
const SESSION_KEY = "seleSharingV1";
const RECONNECT_ALARM = "sele-reconnect";
const RECONNECT_PERIOD_MINUTES = firefox ? 0.4 : 1;
const POPUP_BINDING = "__seleOpenTab";
// Chrome lets a page open tabs for five seconds after an input.
const POPUP_LEASE_MS = 5000;
// Outlasts the host's request timeout, so a busy page cannot outrun its own input.
const POPUP_INPUT_LEASE_MS = 30000;
const POPUPS_PER_INPUT = 5;
let storageError = null;
let writes = Promise.resolve();
let savedSession = "";
function validEndpoint(endpoint) {
  const url = new URL(endpoint);
  if (
    url.protocol !== "ws:" ||
    url.hostname !== "127.0.0.1" ||
    url.pathname !== "/extension" ||
    !url.port ||
    !url.searchParams.get("token") ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Paste the local pairing address from Sele Settings.");
  return url.href;
}
function persistSession() {
  const value = {
    epoch: sharingEpoch,
    tabs: [...shared],
    owners: [...tabOwners],
    blocked: [...blocked],
  };
  const snapshot = JSON.stringify(value);
  if (snapshot === savedSession) return writes;
  savedSession = snapshot;
  const write = writes.then(() => chrome.storage.session.set({ [SESSION_KEY]: value }));
  writes = write.catch((error) => {
    storageError = error;
    throw error;
  });
  // Events may have no caller, but the failure remains latched and blocks automation.
  void writes.catch((error) => {
    connectionError = "Unable to save browser tab ownership: " + error.message;
  });
  return write;
}
async function ensureAlarm() {
  const existing = await chrome.alarms.get(RECONNECT_ALARM);
  if (existing?.periodInMinutes !== RECONNECT_PERIOD_MINUTES)
    await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_PERIOD_MINUTES });
}
async function bootstrap() {
  if (!firefox) {
    await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  }
  const local = await chrome.storage.local.get(PAIRING_KEY);
  const session = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY];
  if (session !== undefined) {
    if (
      !session ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session.epoch) ||
      !Array.isArray(session.tabs) ||
      !session.tabs.every((id) => Number.isInteger(id) && id > 0) ||
      new Set(session.tabs).size !== session.tabs.length ||
      (session.blocked !== undefined &&
        (!Array.isArray(session.blocked) ||
          !session.blocked.every((id) => Number.isInteger(id) && id > 0) ||
          session.blocked.some((id) => session.tabs.includes(id)))) ||
      !Array.isArray(session.owners) ||
      !session.owners.every(
        (entry) =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          session.tabs.includes(entry[0]) &&
          typeof entry[1] === "string" &&
          entry[1].length > 0 &&
          entry[1].length <= 2048,
      )
    )
      throw new Error("Invalid saved browser tab session. Reconnect the extension explicitly.");
    if (new Set(session.owners.map(([id]) => id)).size !== session.owners.length)
      throw new Error("Duplicate saved browser tab ownership. Reconnect the extension explicitly.");
    savedSession = JSON.stringify(session);
    sharingEpoch = session.epoch;
    for (const [id, owner] of session.owners) {
      shared.add(id);
      tabOwners.set(id, owner);
    }
    for (const id of session.blocked ?? []) blocked.add(id);
  } else await persistSession();
  if (local[PAIRING_KEY] !== undefined) {
    pairingEndpoint = validEndpoint(local[PAIRING_KEY]);
    await ensureAlarm();
    void connect(pairingEndpoint, true).catch((error) => {
      connectionError = error.message;
    });
  }
}
let ready = bootstrap().catch((error) => {
  storageError = error;
  connectionError = "Unable to restore browser connection: " + error.message;
  throw error;
});
void ready.catch(() => {});
async function checkReady() {
  await ready;
  await writes;
  if (storageError) throw storageError;
}
function wake() {
  void checkReady()
    .then(async () => {
      if (!pairingEndpoint) return;
      await ensureAlarm();
      if (!socket) await connect(pairingEndpoint, true);
    })
    .catch((error) => {
      connectionError = error.message;
    });
}
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) wake();
});
chrome.runtime.onStartup.addListener(wake);
chrome.runtime.onInstalled.addListener(wake);
const send = (value) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
};
const isPageUrl = (url) => /^https?:\/\//.test(url ?? "") || url === "about:blank";
const navigationTab = (tab) =>
  !tab.url && isPageUrl(tab.pendingUrl) ? { ...tab, url: tab.pendingUrl } : tab;
const checkTabAccess = (id, owner) => {
  if (blocked.has(id)) throw new Error("Tab access was canceled by the user.");
  const existingOwner = tabOwners.get(id);
  if (existingOwner && existingOwner !== owner) throw new Error("Tab belongs to another chat.");
};
const safeTab = async (id, owner) => {
  checkTabAccess(id, owner);
  const tab = navigationTab(await chrome.tabs.get(id));
  checkTabAccess(id, owner);
  // Missing or internal URLs (chrome://, about:config, etc.) are never automated.
  if (!isPageUrl(tab.url)) throw new Error("This browser page cannot be automated.");
  return tab;
};
const summary = (tab) => ({
  id: tab.id,
  title: tab.title ?? "",
  url: tab.url ?? "",
  active: Boolean(tab.active),
  ...(dialogs.has(tab.id) ? { dialog: dialogs.get(tab.id) } : {}),
});
const attach = async (id, owner) => {
  const revision = generation;
  await safeTab(id, owner);
  if (attached.has(id)) return;
  const target = { tabId: id };
  await chrome.debugger.attach(target, "1.3");
  if (generation !== revision || blocked.has(id)) {
    await chrome.debugger.detach(target).catch(() => {});
    throw new Error("Tab sharing was revoked.");
  }
  attached.add(id);
  try {
    // Hidden Chromium pages can acknowledge input without delivering it to the page.
    await chrome.debugger.sendCommand(target, "Emulation.setFocusEmulationEnabled", {
      enabled: true,
    });
    await chrome.debugger.sendCommand(target, "Page.enable");
    if (generation !== revision || blocked.has(id) || !attached.has(id)) {
      throw new Error("Tab sharing was revoked.");
    }
  } catch (error) {
    await detach(id);
    throw error;
  }
};
const detach = async (id) => {
  if (!attached.has(id)) return;
  attached.delete(id);
  dialogs.delete(id);
  diagnostics.delete(id);
  popupLeases.delete(id);
  try {
    await chrome.debugger.detach({ tabId: id });
  } catch {
    /* Tab or debugger was already closed. */
  }
};
async function disconnect() {
  // Revoke live access synchronously, before any potentially slow storage call.
  generation++;
  storageError = new Error("browser connection is being disconnected.");
  pairingEndpoint = null;
  sharingEpoch = crypto.randomUUID();
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const previous = socket;
  socket = null;
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  shared.clear();
  blocked.clear();
  tabOwners.clear();
  popupLeases.clear();
  popupTabs.clear();
  previous?.close();
  const detachments = [...attached].map((id) => detach(id));
  try {
    await writes.catch(() => {});
    // Keep automation blocked until all durable revocation has completed.
    storageError = new Error("browser connection is being disconnected.");
    await chrome.storage.local.remove(PAIRING_KEY);
    await chrome.alarms.clear(RECONNECT_ALARM);
    writes = Promise.resolve();
    await persistSession();
    storageError = null;
  } catch (error) {
    storageError = error;
    connectionError = "Unable to remove saved browser connection: " + error.message;
    throw error;
  } finally {
    await Promise.all(detachments);
  }
}
function retryConnection() {
  if (!pairingEndpoint || socket || reconnectTimer !== null) return;
  const endpoint = pairingEndpoint;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (pairingEndpoint === endpoint && !socket)
      void connect(endpoint, true).catch((error) => {
        connectionError = error instanceof Error ? error.message : String(error);
      });
  }, 1000);
}
async function connect(endpoint, reconnect = false) {
  const url = new URL(validEndpoint(endpoint));
  if (!reconnect) {
    await disconnect();
    await chrome.storage.local.set({ [PAIRING_KEY]: url.href });
    await ensureAlarm();
  }
  pairingEndpoint = url.href;
  connectionError = "";
  const connectionUrl = new URL(url.href);
  connectionUrl.searchParams.set("epoch", sharingEpoch);
  const connection = new WebSocket(connectionUrl.href);
  socket = connection;
  connection.onclose = async () => {
    if (socket !== connection) return;
    socket = null;
    generation++;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    // Keep explicit sharing while retrying the same authenticated connection.
    // Drop old debugger attachments before that connection can resume actions.
    await Promise.all([...attached].map((id) => detach(id)));
    retryConnection();
  };
  // The host can send its first request in the same turn as the open event.
  // Install the receiver before awaiting open so that request cannot be lost.
  connection.onmessage = async (event) => {
    if (socket !== connection) return;
    let request;
    try {
      request = JSON.parse(event.data);
      if (request.method === "pong") return;
      const result = await handle(request.method, request.params ?? {});
      if (socket === connection) send({ id: request.id, result });
    } catch (error) {
      if (socket === connection)
        send({ id: request?.id, error: error instanceof Error ? error.message : String(error) });
    }
  };
  await new Promise((resolve, reject) => {
    connection.onopen = resolve;
    connection.onerror = () => {
      connectionError = "Unable to connect to Sele. Waiting to reconnect.";
      reject(new Error("Sele is unavailable. The saved connection will retry automatically."));
    };
  });
  if (socket !== connection) return;
  connectionError = "";
  heartbeat = setInterval(() => {
    send({ method: "ping" });
    if (firefox) void chrome.alarms.get(RECONNECT_ALARM).catch(() => {});
  }, 20000);
  connection.onerror = () => {
    connectionError = "Connection failed.";
  };
}
// Runs in the page. Chrome raises its window for every tab a page opens itself,
// which on macOS also switches the user's Space, so the extension opens them instead.
function divertPopups(binding, leaseMs) {
  const install = (page) => {
    const report = page[binding];
    if (typeof report !== "function") return;
    report.until = Date.now() + leaseMs;
    if (report.installed) return;
    report.installed = true;
    const nativeOpen = page.open;
    const isNewTab = (target) => String(target).toLowerCase() === "_blank";
    const divert = (address) => {
      if (Date.now() > report.until) return null;
      const url = URL.parse(address, page.document.baseURI);
      if (!url || !["http:", "https:"].includes(url.protocol)) return null;
      const key = Math.random().toString(36).slice(2);
      const send = (next) => report(JSON.stringify({ key, url: next }));
      send(url.href);
      const navigate = (next) => {
        const resolved = URL.parse(next, page.document.baseURI);
        if (resolved) send((url.href = resolved.href));
      };
      const location = {
        get href() {
          return url.href;
        },
        set href(next) {
          navigate(next);
        },
        assign: navigate,
        replace: navigate,
        toString: () => url.href,
      };
      return {
        closed: false,
        opener: null,
        get location() {
          return location;
        },
        set location(next) {
          navigate(next);
        },
        close() {
          this.closed = true;
          send(null);
        },
        focus() {},
        blur() {},
        postMessage() {},
      };
    };
    page.open = function (url, target, features) {
      // Sized windows are usually sign-in popups that need a real window.opener.
      const sized = /\b(popup|width|height|innerwidth|innerheight)\b/i.test(features ?? "");
      if (url && !sized && (!target || isNewTab(target))) {
        const opened = divert(url);
        if (opened) return /\bno(opener|referrer)\b/i.test(features ?? "") ? null : opened;
      }
      return Reflect.apply(nativeOpen, this ?? page, arguments);
    };
    page.addEventListener(
      "click",
      (event) => {
        if (Date.now() > report.until || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        const link = event.composedPath().find((node) => /^a(rea)?$/i.test(node.localName ?? ""));
        if (!link?.href || !isNewTab(link.target) || link.hasAttribute("download")) return;
        const settle = () => {
          if (event.eventPhase === 0 || event.defaultPrevented) return;
          if (divert(link.href)) event.preventDefault();
        };
        // The page decides first, including when it stops the event before it reaches the window.
        for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
          const stop = event[name];
          event[name] = () => {
            stop.call(event);
            page.queueMicrotask(settle);
          };
        }
        page.addEventListener("click", (next) => next === event && settle(), { once: true });
      },
      true,
    );
  };
  const visit = (page) => {
    try {
      install(page);
    } catch {
      /* Cross-origin frames cannot be reached from the page. */
    }
    for (let index = 0; index < page.length; index++) visit(page[index]);
  };
  visit(window);
}
const opensPopups = (method, params) =>
  (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") ||
  (method === "Input.dispatchKeyEvent" && params.type === "keyDown") ||
  params.userGesture === true;
async function containPopups(id, leaseMs) {
  const target = { tabId: id };
  try {
    await chrome.debugger.sendCommand(target, "Runtime.addBinding", { name: POPUP_BINDING });
    await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression: `(${divertPopups})(${JSON.stringify(POPUP_BINDING)}, ${leaseMs})`,
    });
  } catch {
    // A page without a script context, such as one being replaced, cannot open tabs either.
  }
}
async function settlePopups(id, params) {
  if (["mouseReleased", "keyUp"].includes(params.type) || params.userGesture === true) {
    // Chrome can acknowledge input before the page's request to open a tab arrives. A script
    // result cannot overtake it, but an open JavaScript dialog would hold that result back.
    await Promise.race([
      containPopups(id, POPUP_LEASE_MS),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
  }
  await popupWork;
  const lease = popupLeases.get(id);
  if (!lease?.error) return;
  const { error } = lease;
  lease.error = undefined;
  throw new Error("The page's new tab could not be opened: " + error.message);
}
async function openPopup(openerId, lease, payload) {
  const { key, url } = JSON.parse(payload);
  if (url !== null && !isPageUrl(url)) return;
  const popupKey = `${openerId}:${key}`;
  const existing = popupTabs.get(popupKey);
  if (existing !== undefined) {
    await (url === null ? chrome.tabs.remove(existing) : chrome.tabs.update(existing, { url }));
    return;
  }
  if (url === null || lease.left-- <= 0) return;
  const revision = generation;
  const opener = await chrome.tabs.get(openerId);
  const { focused } = await chrome.windows.get(opener.windowId);
  const tab = await chrome.tabs.create({
    url,
    // A user already looking at this tab expects its links to open in front.
    active: opener.active && focused,
    windowId: opener.windowId,
  });
  if (generation !== revision) return;
  popupTabs.set(popupKey, tab.id);
  tabOwners.set(tab.id, lease.owner);
  shared.add(tab.id);
  await persistSession();
}
function queuePopup(openerId, payload) {
  const lease = popupLeases.get(openerId);
  if (!lease) return;
  popupWork = popupWork
    .then(() => openPopup(openerId, lease, payload))
    .catch((error) => {
      lease.error = error;
    });
}
let operations = Promise.resolve();
function handle(method, params) {
  const revision = generation;
  const run = async () => {
    await checkReady();
    if (generation !== revision) throw new Error("Browser connection was revoked.");
    return perform(method, params);
  };
  // A page command may be waiting for its JavaScript dialog to close.
  if (
    method === "getTabs" ||
    (method === "executeCdp" && params.method === "Page.handleJavaScriptDialog")
  ) {
    return run();
  }
  const operation = operations.then(run);
  operations = operation.catch(() => {});
  return operation;
}
async function navigateFirefox(tab, url) {
  const { id } = tab;
  if (tab.url === url && tab.status === "complete") return tab;
  let settle;
  const loaded = new Promise((resolve) => {
    settle = resolve;
  });
  const onUpdated = (updatedId, info) => {
    if (updatedId === id && info.status === "complete") settle(true);
  };
  const onRemoved = (removedId) => {
    if (removedId === id) settle(false);
  };
  const timer = setTimeout(() => settle(false), 15000);
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  try {
    await chrome.tabs.update(id, { url });
    if (!(await loaded)) throw new Error("Firefox did not finish loading the page.");
    return chrome.tabs.get(id);
  } finally {
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  }
}

const firefoxOperate = (tabId, target, action, url) =>
  chrome.scripting.executeScript({
    target: { tabId, ...target },
    func: globalThis.seleFirefoxPageOperation,
    args: [action, url],
  });

function firefoxResult(result) {
  if (!result || result.error)
    throw new Error(
      result?.error?.message || result?.error || "Firefox did not allow access to this page.",
    );
  if (result.result?.error) throw new Error(result.result.error);
  if (!result.result) throw new Error("Firefox did not return a page result.");
  return result.result;
}

function firefoxTarget(action, url) {
  let frameId;
  const local = { ...action };
  for (const key of ["ref", "sourceRef", "targetRef"]) {
    if (local[key] === undefined) continue;
    const match = /^(\d+):(.+)$/.exec(local[key]);
    if (!match) throw new Error("Take a new snapshot before using an element reference.");
    const nextFrame = Number(match[1]);
    if (frameId !== undefined && frameId !== nextFrame)
      throw new Error("Firefox cannot drag an element between separate frames.");
    frameId = nextFrame;
    local[key] = match[2];
  }
  return {
    target: frameId === undefined ? {} : { frameIds: [frameId] },
    action: local,
    url: !frameId ? url : null,
  };
}
async function perform(method, params) {
  const revision = generation;
  const owner = params.owner;
  if (typeof owner !== "string" || !owner || owner.length > 2048)
    throw new Error("A conversation owner is required.");
  if (method === "getTabs") {
    const tabs = [];
    if (typeof chrome.tabs.query === "function") {
      const queried = await chrome.tabs.query({});
      for (const raw of queried) {
        if (!Number.isInteger(raw.id) || blocked.has(raw.id)) continue;
        const tabOwner = tabOwners.get(raw.id);
        if (tabOwner && tabOwner !== owner) continue;
        const tab = navigationTab(raw);
        if (!isPageUrl(tab.url) && !tabOwner) continue;
        tabs.push({
          ...(isPageUrl(tab.url)
            ? summary(tab)
            : { id: tab.id, title: "", url: "", active: tab.active }),
          owned: tabOwner === owner,
          ...(tabOwner ? { owner: tabOwner } : {}),
        });
      }
      return tabs;
    }
    for (const [id, tabOwner] of tabOwners) {
      if (tabOwner !== owner) continue;
      try {
        const tab = navigationTab(await chrome.tabs.get(id));
        const page = isPageUrl(tab.url) ? summary(tab) : { id, url: "", title: "", active: false };
        if (tabOwners.get(id) === owner) tabs.push({ ...page, owned: true, owner });
      } catch {
        // A tab can close while its owner lists tabs.
      }
    }
    return tabs;
  }
  if (method === "createTab") {
    const tab = await chrome.tabs.create({
      url: "about:blank",
      active: Boolean(params.foreground),
    });
    try {
      if (generation !== revision) throw new Error("Browser connection was revoked.");
      tabOwners.set(tab.id, owner);
      shared.add(tab.id);
      await persistSession();
      if (generation !== revision) throw new Error("Browser connection was revoked.");
      return { ...summary(tab), owned: true, owner };
    } catch (error) {
      tabOwners.delete(tab.id);
      shared.delete(tab.id);
      await chrome.tabs.remove(tab.id);
      throw error;
    }
  }

  const id = params.tabId;
  if (method === "closeTab") {
    if (tabOwners.get(id) !== owner) throw new Error("Tab does not belong to this chat.");
    await chrome.tabs.remove(id);
    shared.delete(id);
    tabOwners.delete(id);
    await persistSession();
    return null;
  }
  if (method === "activateTab") {
    const tab = await safeTab(id, owner);
    await chrome.tabs.update(id, { active: true });
    if (tab.windowId !== undefined && chrome.windows?.update) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    return summary(navigationTab(await chrome.tabs.get(id)));
  }
  if (firefox) {
    const tab = await safeTab(id, owner);
    if (generation !== revision) throw new Error("Tab access was revoked.");
    if (method === "navigateFirefox") {
      if (!isPageUrl(params.url)) throw new Error("Unsupported navigation URL.");
      return summary(navigationTab(await navigateFirefox(tab, params.url)));
    }
    if (method === "captureFirefox") {
      const dataUrl = await chrome.tabs.captureTab(id, { format: "png" });
      return { dataUrl };
    }
    if (
      method !== "operateFirefox" ||
      ![
        "snapshot",
        "click",
        "hover",
        "fill",
        "type",
        "select",
        "upload",
        "diagnostics",
        "scroll",
        "drag",
        "wait_check",
        "Input.dispatchKeyEvent",
      ].includes(params.action?.type)
    )
      throw new Error("Unsupported Firefox operation.");
    if (!tab.url.startsWith("http:") && !tab.url.startsWith("https:"))
      throw new Error("Navigate to an HTTP or HTTPS page first.");
    const action = params.action;
    if (action.type === "snapshot") {
      const frames = await firefoxOperate(id, { allFrames: true }, action, tab.url);
      if (generation !== revision) throw new Error("Tab access was revoked.");
      const page = firefoxResult(frames.find((frame) => frame.frameId === 0));
      const snapshots = frames
        .sort((a, b) => a.frameId - b.frameId)
        .flatMap(({ frameId, result }) =>
          typeof result?.snapshot === "string"
            ? [result.snapshot.replace(/^\[([a-f0-9]+-\d+)\]/gm, `[${frameId}:$1]`)]
            : [],
        );
      return { ...page, snapshot: snapshots.join("\n").slice(0, 32000) };
    }
    const target = firefoxTarget(action, tab.url);
    const [result] = await firefoxOperate(id, target.target, target.action, target.url);
    if (generation !== revision) throw new Error("Tab access was revoked.");
    return firefoxResult(result);
  }
  if (method === "getDiagnostics") {
    await attach(id, owner);
    if (generation !== revision) throw new Error("Tab access was revoked.");
    if (!diagnostics.has(id)) {
      diagnostics.set(id, { consoleEntries: [], networkEntries: [] });
      try {
        await chrome.debugger.sendCommand({ tabId: id }, "Runtime.enable");
        await chrome.debugger.sendCommand({ tabId: id }, "Network.enable");
      } catch (error) {
        diagnostics.delete(id);
        throw error;
      }
    }
    return diagnostics.get(id);
  }
  if (method !== "executeCdp" || !cdpMethods.has(params.method))
    throw new Error("Unsupported browser operation.");
  const command = params.params ?? {};
  if (params.method === "Page.navigate" && !isPageUrl(command.url))
    throw new Error("Unsupported navigation URL.");
  await attach(id, owner);
  if (generation !== revision) throw new Error("Tab access was revoked.");
  checkTabAccess(id, owner);
  if (opensPopups(params.method, command)) {
    popupLeases.set(id, { owner, left: POPUPS_PER_INPUT, error: popupLeases.get(id)?.error });
    await containPopups(id, POPUP_INPUT_LEASE_MS);
    if (generation !== revision) throw new Error("Tab access was revoked.");
    checkTabAccess(id, owner);
  }
  const result = await chrome.debugger.sendCommand({ tabId: id }, params.method, command);
  await settlePopups(id, command);
  return result ?? {};
}

const cdpMethods = new Set([
  "Accessibility.getFullAXTree",
  "DOM.getContentQuads",
  "DOM.resolveNode",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.setFileInputFiles",
  "Emulation.clearDeviceMetricsOverride",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.setEmulatedMedia",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.insertText",
  "Page.captureScreenshot",
  "Page.enable",
  "Page.getLayoutMetrics",
  "Page.handleJavaScriptDialog",
  "Page.navigate",
  "Runtime.callFunctionOn",
  "Runtime.evaluate",
  "Runtime.releaseObject",
]);

if (!firefox) {
  chrome.debugger.onEvent.addListener(({ tabId }, method, params) => {
    if (!attached.has(tabId)) return;
    if (method === "Page.frameNavigated") send({ event: { type: "message", tabId, method } });
    if (method === "Page.javascriptDialogOpening") {
      dialogs.set(tabId, {
        type: params.type,
        message: params.message.slice(0, 1000),
        defaultPrompt: params.defaultPrompt?.slice(0, 1000),
      });
    } else if (method === "Page.javascriptDialogClosed") {
      dialogs.delete(tabId);
    } else if (method === "Runtime.bindingCalled" && params.name === POPUP_BINDING) {
      queuePopup(tabId, params.payload);
    }
    const observed = diagnostics.get(tabId);
    if (!observed) return;
    const append = (list, entry) => {
      list.push(entry);
      if (list.length > 30) list.shift();
    };
    if (method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(params.type)) {
      append(observed.consoleEntries, {
        level: params.type,
        message: params.args
          .map((arg) => String(arg.value ?? arg.description ?? arg.type))
          .join(" ")
          .slice(0, 500),
      });
    } else if (method === "Runtime.exceptionThrown") {
      const { exception, text } = params.exceptionDetails;
      append(observed.consoleEntries, {
        level: "error",
        message: (exception?.description ?? text).slice(0, 500),
      });
    } else if (method === "Network.responseReceived" && params.response.status >= 400) {
      append(observed.networkEntries, {
        url: params.response.url.slice(0, 1000),
        status: params.response.status,
      });
    } else if (method === "Network.loadingFailed" && !params.canceled) {
      append(observed.networkEntries, { type: params.type, error: params.errorText });
    }
  });
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (!attached.delete(source.tabId)) return;
    dialogs.delete(source.tabId);
    diagnostics.delete(source.tabId);
    popupLeases.delete(source.tabId);
    if (reason === "canceled_by_user") {
      blocked.add(source.tabId);
      shared.delete(source.tabId);
      tabOwners.delete(source.tabId);
      void persistSession().catch(() => {});
    }
    send({ event: { type: "detach", tabId: source.tabId } });
  });
}
chrome.tabs.onRemoved.addListener((id) => {
  if (shared.delete(id) || attached.has(id)) send({ event: { type: "detach", tabId: id } });
  tabOwners.delete(id);
  blocked.delete(id);
  attached.delete(id);
  dialogs.delete(id);
  diagnostics.delete(id);
  popupLeases.delete(id);
  for (const [key, tabId] of popupTabs) if (tabId === id) popupTabs.delete(key);
  void ready.then(() => persistSession()).catch(() => {});
});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (firefox && sender.url !== chrome.runtime.getURL("popup.html")) return false;
  (async () => {
    await ready.catch((error) => {
      if (!["connect", "disconnect"].includes(message.action)) throw error;
    });
    if (!["connect", "disconnect"].includes(message.action)) await checkReady();
    if (message.action === "connect") {
      ready = Promise.resolve();
      await connect(message.endpoint);
    }
    if (message.action === "disconnect") {
      await disconnect();
      ready = Promise.resolve();
    }
    return {
      connected: socket?.readyState === WebSocket.OPEN,
      paired: pairingEndpoint !== null,
      error: connectionError,
    };
  })().then(
    (result) => respond(result),
    (error) => respond({ error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
});
