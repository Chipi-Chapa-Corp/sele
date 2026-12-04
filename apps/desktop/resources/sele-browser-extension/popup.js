const firefox = globalThis.browser?.runtime?.getURL("")?.startsWith("moz-extension:") === true;
const chrome = firefox ? globalThis.browser : globalThis.chrome;
const status = document.getElementById("status");
const error = document.getElementById("error");
const permissions = document.getElementById("permissions");
const grantPermissions = document.getElementById("grant-permissions");
const settings = document.getElementById("settings");
const pairing = document.getElementById("pairing");
const disconnect = document.getElementById("disconnect");
let initialized = false;
let hasHostPermission = !firefox;

async function syncPermissions() {
  if (!firefox || !chrome.permissions?.contains) return;
  try {
    hasHostPermission = await chrome.permissions.contains({ origins: ["<all_urls>"] });
    permissions.hidden = hasHostPermission;
  } catch {
    permissions.hidden = true;
  }
}

async function refresh(action, extra = {}) {
  try {
    const result = await chrome.runtime.sendMessage({ action, ...extra });
    error.hidden = !result.error;
    error.textContent = result.error || "";
    if (typeof result.paired !== "boolean") {
      status.textContent = "Extension update has not loaded yet.";
      return;
    }
    status.textContent = result.connected
      ? "Connected. Sele can use open web tabs in this browser."
      : result.paired
        ? "Reconnecting automatically…"
        : "Connect once to get started.";
    pairing.hidden = result.paired;
    disconnect.hidden = !result.paired;
    if (!initialized || action === "connect" || action === "disconnect")
      settings.open = !result.paired;
    initialized = true;
  } catch (failure) {
    error.hidden = false;
    error.textContent = failure instanceof Error ? failure.message : String(failure);
    status.textContent = "Unable to read connection status.";
  }
  await syncPermissions();
}

grantPermissions.onclick = async () => {
  if (!firefox || !chrome.permissions?.request) return;
  try {
    hasHostPermission = await chrome.permissions.request({ origins: ["<all_urls>"] });
    permissions.hidden = hasHostPermission;
  } catch (failure) {
    error.hidden = false;
    error.textContent = failure instanceof Error ? failure.message : String(failure);
  }
};

pairing.onsubmit = async (event) => {
  event.preventDefault();
  if (firefox && !hasHostPermission && chrome.permissions?.request) {
    try {
      hasHostPermission = await chrome.permissions.request({ origins: ["<all_urls>"] });
      permissions.hidden = hasHostPermission;
    } catch {
      // Allow pairing to proceed; the banner stays visible so the user can retry.
    }
  }
  await refresh("connect", { endpoint: document.getElementById("endpoint").value });
  if (pairing.hidden) document.getElementById("endpoint").value = "";
};
disconnect.onclick = () => refresh("disconnect");
refresh("status");
setInterval(() => refresh("status"), 1500);
