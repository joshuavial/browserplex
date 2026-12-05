/*
 * bp Firefox extension background script (Manifest V2: Firefox keeps MV2, and only MV2's
 * tabs.executeScript accepts a code string, which `bp eval` needs).
 *
 * Commands arrive ONLY from the bp native host port (runtime.connectNative); there is no
 * runtime.onMessage / onMessageExternal listener. Every tab-targeted command must name a tab this
 * extension opened for bp, so bp can never read, drive or close the user's own tabs.
 */
"use strict";

const HOST = "browserplex";
// Under the daemon's 30s command timeout, so a slow page still answers instead of failing.
const NAV_TIMEOUT_MS = 25000;
let enabled = false;
let port = null;
const owned = new Set();

function render() {
  browser.browserAction.setBadgeText({ text: enabled ? "ON" : "" });
  browser.browserAction.setBadgeBackgroundColor({ color: enabled ? "#c62828" : "#777" });
  browser.browserAction.setTitle({
    title: enabled ? "bp control: ON (bp can open and drive its own background tabs). Click to turn off." : "bp control: OFF (click to turn on)",
  });
}

function requireOwned(tabId) {
  if (!owned.has(tabId)) throw new Error(`tab ${tabId} was not opened by bp; refusing`);
  return tabId;
}

function waitComplete(tabId) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(onUpdated);
      browser.tabs.get(tabId).then((t) => resolve({ url: t.url }), () => resolve({ url: "" }));
    };
    const onUpdated = (id, info, tab) => {
      if (id !== tabId) return;
      // A same-document navigation (fragment, history.pushState entry) changes the url without a new load.
      if (info.status === "complete" || (info.url && tab.status === "complete")) done();
    };
    // shortcut: pages that never reach "complete" (long polls) return after NAV_TIMEOUT_MS anyway.
    const timer = setTimeout(done, NAV_TIMEOUT_MS);
    browser.tabs.onUpdated.addListener(onUpdated, { tabId, properties: ["status", "url"] });
  });
}

const handlers = {
  async create({ url }) {
    const tab = await browser.tabs.create({ active: false, url: url || "about:blank" });
    owned.add(tab.id);
    if (url) return { tabId: tab.id, ...(await waitComplete(tab.id)) };
    return { tabId: tab.id, url: tab.url };
  },
  async close({ tabId }) {
    requireOwned(tabId);
    owned.delete(tabId);
    await browser.tabs.remove(tabId).catch(() => {});
    return {};
  },
  async list() {
    const out = [];
    for (const id of owned) {
      try {
        const t = await browser.tabs.get(id);
        out.push({ tabId: id, url: t.url, active: t.active });
      } catch {
        owned.delete(id); // closed by the user
      }
    }
    return out;
  },
  async navigate({ tabId, url }) {
    requireOwned(tabId);
    const wait = waitComplete(tabId);
    await browser.tabs.update(tabId, { url });
    return wait;
  },
  async back({ tabId }) {
    requireOwned(tabId);
    const wait = waitComplete(tabId);
    await browser.tabs.goBack(tabId);
    return wait;
  },
  async exec({ tabId, code }) {
    requireOwned(tabId);
    const [value] = await browser.tabs.executeScript(tabId, { code, runAt: "document_idle" });
    return value === undefined ? null : value;
  },
  async capture({ tabId, rect }) {
    requireOwned(tabId);
    return { dataUrl: await browser.tabs.captureTab(tabId, rect ? { format: "png", rect } : { format: "png" }) };
  },
};

async function onCommand(msg) {
  if (!msg || typeof msg.id !== "number" || typeof msg.cmd !== "string") return;
  const reply = (body) => port && port.postMessage({ id: msg.id, ...body });
  const fn = Object.prototype.hasOwnProperty.call(handlers, msg.cmd) ? handlers[msg.cmd] : null;
  if (!fn) return reply({ ok: false, error: `unsupported firefox-ext command: ${msg.cmd}` });
  try {
    reply({ ok: true, result: await fn(msg.args || {}) });
  } catch (e) {
    reply({ ok: false, error: e && e.message ? e.message : String(e) });
  }
}

function connect() {
  if (!enabled || port) return;
  port = browser.runtime.connectNative(HOST);
  port.onMessage.addListener(onCommand);
  port.onDisconnect.addListener((p) => {
    if (p.error) console.warn("bp native host disconnected:", p.error.message);
    port = null;
    // Host crashed or is not installed: retry while control stays on.
    if (enabled) setTimeout(connect, 2000);
  });
}

async function setEnabled(on) {
  enabled = on;
  await browser.storage.local.set({ enabled: on });
  render();
  if (on) connect();
  else if (port) {
    port.disconnect();
    port = null;
  }
}

browser.browserAction.onClicked.addListener(() => setEnabled(!enabled));

(async () => {
  // Off by default after install. An admin policy (storage.managed "enabled") may preset it;
  // the live test uses that on a throwaway profile because it cannot click the toolbar button.
  const managed = await browser.storage.managed.get("enabled").catch(() => ({}));
  const local = await browser.storage.local.get("enabled");
  await setEnabled(managed.enabled === true || local.enabled === true);
})();
