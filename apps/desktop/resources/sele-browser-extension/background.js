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
let connectionError = "";
const PAIRING_KEY = "selePairingV1";
const SESSION_KEY = "seleSharingV1";
const RECONNECT_ALARM = "sele-reconnect";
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
  if (!(await chrome.alarms.get(RECONNECT_ALARM)))
    await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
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
const safeTab = async (id) => {
  if (!shared.has(id)) throw new Error("This tab is not available to Sele.");
  const tab = navigationTab(await chrome.tabs.get(id));
  if (!shared.has(id)) throw new Error("Tab sharing was revoked.");
  // A pending URL comes from Chrome's navigation state, including a new blank tab.
  // Missing or unsupported URLs never grant access to internal browser pages.
  if (!isPageUrl(tab.url)) throw new Error("This browser page cannot be automated.");
  return tab;
};
const summary = (tab) => ({
  id: tab.id,
  title: tab.title ?? "",
  url: tab.url ?? "",
  active: tab.active,
});
const attach = async (id) => {
  const revision = generation;
  await safeTab(id);
  if (attached.has(id)) return;
  const target = { tabId: id };
  await chrome.debugger.attach(target, "1.3");
  if (generation !== revision || !shared.has(id)) {
    await chrome.debugger.detach(target).catch(() => {});
    throw new Error("Tab sharing was revoked.");
  }
  attached.add(id);
  try {
    // Hidden Chromium pages can acknowledge input without delivering it to the page.
    await chrome.debugger.sendCommand(target, "Emulation.setFocusEmulationEnabled", {
      enabled: true,
    });
    if (generation !== revision || !shared.has(id) || !attached.has(id)) {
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
  heartbeat = setInterval(() => send({ method: "ping" }), 20000);
  connection.onerror = () => {
    connectionError = "Connection failed.";
  };
}
let operations = Promise.resolve();
function handle(method, params) {
  const revision = generation;
  const operation = operations.then(async () => {
    await checkReady();
    if (generation !== revision) throw new Error("Browser connection was revoked.");
    return perform(method, params);
  });
  operations = operation.catch(() => {});
  return operation;
}
async function perform(method, params) {
  const revision = generation;
  const owner = params.owner;
  if (typeof owner !== "string" || !owner || owner.length > 2048)
    throw new Error("A conversation owner is required.");
  if (method === "getTabs") {
    const tabs = [];
    for (const [id, tabOwner] of tabOwners) {
      if (tabOwner !== owner) continue;
      try {
        const tab = navigationTab(await chrome.tabs.get(id));
        const page = isPageUrl(tab.url) ? summary(tab) : { id, url: "", title: "" };
        if (tabOwners.get(id) === owner) tabs.push({ ...page, owner });
      } catch {
        // A tab can close while its owner lists tabs.
      }
    }
    return tabs;
  }
  if (method === "createTab") {
    const tab = await chrome.tabs.create({ url: "about:blank", active: false });
    try {
      if (generation !== revision) throw new Error("Browser connection was revoked.");
      tabOwners.set(tab.id, owner);
      shared.add(tab.id);
      await persistSession();
      if (generation !== revision) throw new Error("Browser connection was revoked.");
      return { ...summary(tab), owner };
    } catch (error) {
      tabOwners.delete(tab.id);
      shared.delete(tab.id);
      await chrome.tabs.remove(tab.id);
      throw error;
    }
  }

  const id = params.tabId;
  if (tabOwners.get(id) !== owner) throw new Error("Tab does not belong to this chat.");
  if (method === "closeTab") {
    await chrome.tabs.remove(id);
    shared.delete(id);
    tabOwners.delete(id);
    await persistSession();
    return null;
  }
  if (firefox) {
    const tab = await safeTab(id);
    if (generation !== revision || tabOwners.get(id) !== owner)
      throw new Error("Tab access was revoked.");
    if (method === "navigateFirefox") {
      if (!isPageUrl(params.url)) throw new Error("Unsupported navigation URL.");
      await chrome.tabs.update(id, { url: params.url });
      return {};
    }
    if (
      method !== "operateFirefox" ||
      !["snapshot", "click", "fill", "Input.dispatchKeyEvent"].includes(params.action?.type)
    )
      throw new Error("Unsupported Firefox operation.");
    if (!tab.url.startsWith("http:") && !tab.url.startsWith("https:"))
      throw new Error("Navigate to an HTTP or HTTPS page first.");
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: id, frameIds: [0] },
      func: globalThis.seleFirefoxPageOperation,
      args: [params.action, tab.url],
    });
    if (!result || result.error)
      throw new Error(result?.error || "Firefox did not allow access to this page.");
    if (generation !== revision || tabOwners.get(id) !== owner)
      throw new Error("Tab access was revoked.");
    if (result.result?.error) throw new Error(result.result.error);
    if (!result.result) throw new Error("Firefox did not return a page result.");
    return result.result;
  }
  if (method !== "executeCdp" || !cdpMethods.has(params.method))
    throw new Error("Unsupported browser operation.");
  const command = params.params ?? {};
  if (params.method === "Page.navigate" && !isPageUrl(command.url))
    throw new Error("Unsupported navigation URL.");
  await attach(id);
  if (generation !== revision || tabOwners.get(id) !== owner)
    throw new Error("Tab access was revoked.");
  return (await chrome.debugger.sendCommand({ tabId: id }, params.method, command)) ?? {};
}

const cdpMethods = new Set([
  "Accessibility.getFullAXTree",
  "DOM.getContentQuads",
  "DOM.resolveNode",
  "DOM.scrollIntoViewIfNeeded",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Page.enable",
  "Page.navigate",
  "Runtime.callFunctionOn",
  "Runtime.releaseObject",
]);

if (!firefox) {
  chrome.debugger.onEvent.addListener((source, method) => {
    if (method === "Page.frameNavigated" && attached.has(source.tabId))
      send({ event: { type: "message", tabId: source.tabId, method } });
  });
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (!attached.delete(source.tabId)) return;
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
  if (shared.delete(id)) send({ event: { type: "detach", tabId: id } });
  tabOwners.delete(id);
  blocked.delete(id);
  attached.delete(id);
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
