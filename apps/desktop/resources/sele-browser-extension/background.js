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
const fileChooserLeases = new Map();
const firefoxArmedTabs = new Set();
let connectionError = "";
const PAIRING_KEY = "selePairingV1";
const SESSION_KEY = "seleSharingV1";
const RECONNECT_ALARM = "sele-reconnect";
const RECONNECT_PERIOD_MINUTES = firefox ? 0.4 : 1;
const FILE_CHOOSER_LEASE_MS = 5000;
const FILE_CHOOSER_INPUT_LEASE_MS = 30000;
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
const clearFileChooserLease = (id, disable = false) => {
  const lease = fileChooserLeases.get(id);
  if (!lease) return;
  if (lease.timer !== null && typeof clearTimeout === "function") clearTimeout(lease.timer);
  fileChooserLeases.delete(id);
  if (disable && attached.has(id)) {
    void chrome.debugger
      .sendCommand({ tabId: id }, "Page.setInterceptFileChooserDialog", { enabled: false })
      .catch(() => {});
  }
};
const triggersFileChooser = (method, params) =>
  (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") ||
  (method === "Input.dispatchKeyEvent" && params.type === "keyDown") ||
  params.userGesture === true;
const holdFileChooserInterception = async (id, leaseMs) => {
  let lease = fileChooserLeases.get(id);
  if (!lease) {
    try {
      await chrome.debugger.sendCommand({ tabId: id }, "Page.setInterceptFileChooserDialog", {
        enabled: true,
      });
    } catch {
      return;
    }
    lease = { timer: null };
    fileChooserLeases.set(id, lease);
  }
  if (lease.timer !== null && typeof clearTimeout === "function") clearTimeout(lease.timer);
  lease.timer =
    typeof setTimeout === "function"
      ? setTimeout(() => clearFileChooserLease(id, true), leaseMs)
      : null;
};
const settleFileChooser = async (id, params) => {
  if (!fileChooserLeases.has(id)) return;
  if (!(["mouseReleased", "keyUp"].includes(params.type) || params.userGesture === true)) return;
  if (typeof setTimeout === "function") {
    let timer = null;
    await Promise.race([
      chrome.debugger
        .sendCommand({ tabId: id }, "Runtime.evaluate", { expression: "0" })
        .catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 250);
      }),
    ]);
    if (timer !== null && typeof clearTimeout === "function") clearTimeout(timer);
  } else {
    await chrome.debugger
      .sendCommand({ tabId: id }, "Runtime.evaluate", { expression: "0" })
      .catch(() => {});
  }
  if (fileChooserLeases.has(id)) await holdFileChooserInterception(id, FILE_CHOOSER_LEASE_MS);
};
const detach = async (id) => {
  clearFileChooserLease(id, false);
  if (!attached.has(id)) return;
  attached.delete(id);
  dialogs.delete(id);
  diagnostics.delete(id);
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
  firefoxArmedTabs.clear();
  for (const id of fileChooserLeases.keys()) clearFileChooserLease(id, false);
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
const operations = new Map();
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
  // A stalled page must not block other tabs or chats.
  const key = params.tabId ?? `create:${params.owner}`;
  const operation = (operations.get(key) ?? Promise.resolve()).then(run);
  const settled = operation
    .catch(() => {})
    .finally(() => {
      if (operations.get(key) === settled) operations.delete(key);
    });
  operations.set(key, settled);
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

const firefoxMainScript = (tabId, target, func, args = []) =>
  chrome.scripting.executeScript({
    target: { tabId, ...target },
    world: "MAIN",
    func,
    args,
  });

async function readFirefoxFileChooser(tabId) {
  try {
    const frames = await firefoxMainScript(
      tabId,
      { allFrames: true },
      globalThis.seleFirefoxReadFileChooser,
    );
    let latest = null;
    for (const frame of frames ?? []) {
      const value = frame?.result;
      if (!value || typeof value.id !== "string") continue;
      if (!latest || (value.capturedAt ?? 0) >= (latest.capturedAt ?? 0)) {
        latest = {
          frameId: frame.frameId,
          id: value.id,
          multiple: Boolean(value.multiple),
          ...(value.accept ? { accept: value.accept } : {}),
          capturedAt: value.capturedAt ?? 0,
        };
      }
    }
    return latest;
  } catch {
    return null;
  }
}

async function armFirefoxFileChooser(tabId, leaseMs) {
  firefoxArmedTabs.add(tabId);
  try {
    await firefoxMainScript(tabId, { allFrames: true }, globalThis.seleFirefoxArmFileChooser, [
      leaseMs,
    ]);
  } catch {
    // Pages without a scriptable document cannot open file pickers.
  }
}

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
        let fileChooser;
        if (firefox && firefoxArmedTabs.has(raw.id) && isPageUrl(tab.url)) {
          const pending = await readFirefoxFileChooser(raw.id);
          if (pending) {
            fileChooser = {
              multiple: pending.multiple,
              ...(pending.accept ? { accept: pending.accept } : {}),
            };
          }
        }
        tabs.push({
          ...(isPageUrl(tab.url)
            ? summary(tab)
            : { id: tab.id, title: "", url: "", active: tab.active }),
          ...(fileChooser ? { fileChooser } : {}),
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
    firefoxArmedTabs.delete(id);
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
      firefoxArmedTabs.delete(id);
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
    if (action.type === "upload" && action.ref === undefined && action.selector === undefined) {
      const pending = await readFirefoxFileChooser(id);
      if (generation !== revision) throw new Error("Tab access was revoked.");
      if (!pending) {
        throw new Error(
          `No file picker is open in Firefox tab ${id}. Click the page's upload button first, or pass ref or selector for an <input type="file">.`,
        );
      }
      const [answered] = await firefoxMainScript(
        id,
        { frameIds: [pending.frameId] },
        globalThis.seleFirefoxAnswerFileChooser,
        [pending.id, action.files],
      );
      if (generation !== revision) throw new Error("Tab access was revoked.");
      return firefoxResult(answered);
    }
    if (
      action.type === "upload" &&
      action.ref === undefined &&
      typeof action.selector === "string"
    ) {
      const probeFrames = await firefoxOperate(
        id,
        { allFrames: true },
        { type: "find_file_input", selector: action.selector },
        null,
      );
      if (generation !== revision) throw new Error("Tab access was revoked.");
      let matchedFrameId;
      let totalMatches = 0;
      for (const frame of probeFrames) {
        if (frame.result?.error) throw new Error(frame.result.error);
        const count = Number(frame.result?.count ?? 0);
        if (count > 0) {
          totalMatches += count;
          matchedFrameId = frame.frameId;
        }
      }
      if (totalMatches === 0) throw new Error("No file input matched that selector.");
      if (totalMatches > 1) {
        throw new Error(
          "Selector matched multiple file inputs; use a more specific selector or ref.",
        );
      }
      const [result] = await firefoxOperate(
        id,
        { frameIds: [matchedFrameId] },
        action,
        matchedFrameId === 0 ? tab.url : null,
      );
      if (generation !== revision) throw new Error("Tab access was revoked.");
      return firefoxResult(result);
    }
    const armsChooser =
      action.type === "click" ||
      (action.type === "Input.dispatchKeyEvent" && action.eventType === "keyDown");
    const settlesChooser = action.type === "click" || action.type === "Input.dispatchKeyEvent";
    let beforeChooser = null;
    if (settlesChooser) {
      beforeChooser = await readFirefoxFileChooser(id);
    }
    if (armsChooser) {
      await armFirefoxFileChooser(id, FILE_CHOOSER_INPUT_LEASE_MS);
      if (generation !== revision) throw new Error("Tab access was revoked.");
    }
    const target = firefoxTarget(action, tab.url);
    const [result] = await firefoxOperate(id, target.target, target.action, target.url);
    if (generation !== revision) throw new Error("Tab access was revoked.");
    const output = firefoxResult(result);
    if (settlesChooser && firefoxArmedTabs.has(id)) {
      if (action.type === "click" || action.eventType === "keyUp") {
        await armFirefoxFileChooser(id, FILE_CHOOSER_LEASE_MS);
      }
      const afterChooser = await readFirefoxFileChooser(id);
      if (afterChooser && afterChooser.id !== beforeChooser?.id) {
        return {
          ...output,
          fileChooser: {
            multiple: afterChooser.multiple,
            ...(afterChooser.accept ? { accept: afterChooser.accept } : {}),
          },
        };
      }
    }
    return output;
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
  if (triggersFileChooser(params.method, command)) {
    await holdFileChooserInterception(id, FILE_CHOOSER_INPUT_LEASE_MS);
    if (generation !== revision) throw new Error("Tab access was revoked.");
    checkTabAccess(id, owner);
  }
  const result = await chrome.debugger.sendCommand({ tabId: id }, params.method, command);
  await settleFileChooser(id, command);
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
    if (method === "Page.frameNavigated") {
      send({
        event: {
          type: "message",
          tabId,
          method,
          frameId: params?.frame?.id,
          isTopFrame: !params?.frame?.parentId,
        },
      });
    }
    if (method === "Page.fileChooserOpened" && Number.isInteger(params?.backendNodeId)) {
      send({
        event: {
          type: "fileChooser",
          tabId,
          frameId: params.frameId,
          multiple: params.mode === "selectMultiple",
          backendNodeId: params.backendNodeId,
        },
      });
    }
    if (method === "Page.javascriptDialogOpening") {
      dialogs.set(tabId, {
        type: params.type,
        message: params.message.slice(0, 1000),
        defaultPrompt: params.defaultPrompt?.slice(0, 1000),
      });
    } else if (method === "Page.javascriptDialogClosed") {
      dialogs.delete(tabId);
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
    clearFileChooserLease(source.tabId, false);
    if (!attached.delete(source.tabId)) return;
    dialogs.delete(source.tabId);
    diagnostics.delete(source.tabId);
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
  clearFileChooserLease(id, false);
  firefoxArmedTabs.delete(id);
  if (shared.delete(id) || attached.has(id)) send({ event: { type: "detach", tabId: id } });
  tabOwners.delete(id);
  blocked.delete(id);
  attached.delete(id);
  dialogs.delete(id);
  diagnostics.delete(id);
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
