import {
  IN_PAGE_ARIA_HELPERS,
  IN_PAGE_ELEMENT_TEXT_FN,
  IN_PAGE_PAGE_TEXT_FN,
  IN_PAGE_SNAPSHOT_FN,
  IN_PAGE_WAIT_FN,
  resolveTargetSpec,
  type RealFirefoxSession,
  type RealFirefoxSnapshotResult,
  type RealFirefoxTabInfo,
} from "./real-firefox.js";
import { redactInventoryUrl } from "./url.js";
import type { RefMap } from "./types.js";

/**
 * `firefox-ext`: drive the user's everyday Firefox through the bp WebExtension (firefox-ext/) and its
 * native-messaging host, with no remote-debugging port, so Firefox never enters WebDriver (robot) mode.
 *
 * Wire: daemon <-unix socket-> native host (src/firefox-ext/host.ts) <-stdio-> extension background.
 * The host dials the daemon socket and sends `__ext_attach`; from then on the daemon writes
 * `{id, cmd, args}` lines and the extension answers `{id, ok, result | error}` lines.
 */

export const EXT_ATTACH_TOOL = "__ext_attach";
const DEFAULT_TIMEOUT_MS = 30_000;
const LINK_WAIT_MS = 5_000;
const DISCONNECTED = "Firefox extension disconnected (bp control was turned off, or Firefox quit)";

export type FirefoxExtSession = Omit<RealFirefoxSession, "kind" | "wsUrl" | "sessionId" | "send" | "upload"> & {
  kind: "firefox-ext";
};

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

interface Link {
  write: (line: string) => void;
  close: () => void;
  pending: Map<number, Pending>;
}

let link: Link | null = null;
let nextId = 1;
const linkWaiters = new Set<() => void>();

/**
 * Register a freshly attached native-host connection as the extension link. Returns null while another
 * link is live: one Firefox at a time, so a second profile with control on can never take over (its host
 * keeps redialing and gets in once the first link drops). Otherwise returns the handlers the socket owner
 * must call for each later line and on close.
 */
export function attachExtensionLink(write: (line: string) => void, close: () => void): {
  onLine: (line: string) => void;
  onClose: () => void;
} | null {
  if (link) return null;
  const mine: Link = { write, close, pending: new Map() };
  link = mine;
  for (const wake of linkWaiters) wake();
  linkWaiters.clear();
  return {
    onLine(line: string) {
      let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const p = mine.pending.get(msg.id);
      if (!p) return;
      mine.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok === true) p.resolve(msg.result);
      else p.reject(new Error(typeof msg.error === "string" ? msg.error : "Firefox extension command failed"));
    },
    onClose() {
      failAll(mine, DISCONNECTED);
      if (link === mine) link = null;
    },
  };
}

function failAll(l: Link, reason: string): void {
  for (const [id, p] of l.pending) {
    l.pending.delete(id);
    clearTimeout(p.timer);
    p.reject(new Error(reason));
  }
}

export function extensionConnected(): boolean {
  return link !== null;
}

async function waitForLink(timeoutMs: number): Promise<Link> {
  if (link) return link;
  await new Promise<void>((resolve) => {
    const wake = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      linkWaiters.delete(wake);
      resolve();
    }, timeoutMs);
    linkWaiters.add(wake);
  });
  if (!link) {
    throw new Error(
      "The bp Firefox extension is not connected. In Firefox, click the bp toolbar button so it shows ON " +
        "(control is off by default). If it is ON already, install the native host with `bp firefox-ext install-host` " +
        "and restart Firefox. See docs/firefox-ext.md.",
    );
  }
  return link;
}

/** Send one command to the extension over the current link. */
export async function extCommand<T = unknown>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  return sendOn<T>(await waitForLink(LINK_WAIT_MS), cmd, args, timeoutMs);
}

function sendOn<T>(l: Link, cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
  // The link can drop while we waited for it; never queue on a dead link (it would only time out).
  if (l !== link) return Promise.reject(new Error(DISCONNECTED));
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      l.pending.delete(id);
      reject(new Error(`Firefox extension did not answer '${cmd}' within ${timeoutMs}ms`));
    }, timeoutMs);
    l.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
    l.write(JSON.stringify({ id, cmd, args }) + "\n");
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Content-script code that calls an in-page function declaration with JSON args. */
function callCode(fnDecl: string, args: unknown[]): string {
  return `(${fnDecl})(...${JSON.stringify(args)})`;
}

// In-page actions. They run in the extension's content-script world, so events they dispatch are
// untrusted (isTrusted === false); element.click() still runs default activation (links, buttons, forms).
const FIND_FN = `(spec) => {
  ${IN_PAGE_ARIA_HELPERS}
  const { element } = findByRefOrSelector(spec);
  if (!element) return { status: "missing" };
  if (!isVisible(element)) return { status: "hidden" };
  element.scrollIntoView({ block: "center", inline: "center" });
  const r = element.getBoundingClientRect();
  return { status: "ok", x: r.left + r.width / 2, y: r.top + r.height / 2 };
}`;

const POINTER_FN = `(spec, kind) => {
  ${IN_PAGE_ARIA_HELPERS}
  const { element: el } = findByRefOrSelector(spec);
  if (!el) throw new Error("element vanished");
  const r = el.getBoundingClientRect();
  const init = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
  const fire = (type) => el.dispatchEvent(type.startsWith("pointer") ? new PointerEvent(type, { ...init, pointerType: "mouse" }) : new MouseEvent(type, init));
  for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) fire(t);
  if (kind === "click") {
    fire("pointerdown"); fire("mousedown");
    if (typeof el.focus === "function") el.focus();
    fire("pointerup"); fire("mouseup");
    el.click();
  }
  return location.href;
}`;

const TYPE_FN = `(spec, text, submit) => {
  ${IN_PAGE_ARIA_HELPERS}
  const { element: el } = findByRefOrSelector(spec);
  if (!el) throw new Error("element vanished");
  el.focus();
  const isField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
  let done = false;
  if (isField) {
    el.select();
    done = document.execCommand("insertText", false, text) && el.value === text;
    if (!done) {
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (el.isContentEditable) {
    document.execCommand("selectAll");
    if (!document.execCommand("insertText", false, text)) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
    }
  } else {
    throw new Error("element is not a text field or contenteditable");
  }
  if (submit) {
    const opts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const go = el.dispatchEvent(new KeyboardEvent("keydown", opts));
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
    if (go && el.form) el.form.requestSubmit();
  }
  return location.href;
}`;

const KEY_FN = `(mods, key) => {
  const el = document.activeElement || document.body;
  const init = { key, bubbles: true, cancelable: true, composed: true, ctrlKey: mods.includes("Control"), shiftKey: mods.includes("Shift"), altKey: mods.includes("Alt"), metaKey: mods.includes("Meta") };
  el.dispatchEvent(new KeyboardEvent("keydown", init));
  if (key.length === 1) el.dispatchEvent(new KeyboardEvent("keypress", init));
  el.dispatchEvent(new KeyboardEvent("keyup", init));
  return location.href;
}`;

const SCROLL_FN = `(spec, dx, dy) => {
  ${IN_PAGE_ARIA_HELPERS}
  let target = null;
  if (spec) {
    target = findByRefOrSelector(spec).element;
    if (!target) throw new Error("element not found");
  }
  const scroller = target || window;
  scroller.scrollBy(dx, dy);
  // Notify scroll listeners: hidden background tabs may not deliver a scroll event on their own.
  (target || window).dispatchEvent(new Event("scroll"));
  return target ? { sx: target.scrollLeft, sy: target.scrollTop } : { sx: window.scrollX, sy: window.scrollY };
}`;

const PAGE_SIZE_FN = `() => ({
  w: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0),
  h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
})`;

/** Open a firefox-ext session: one background tab owned by bp in the user's Firefox. */
export async function connectFirefoxExt(): Promise<FirefoxExtSession> {
  // Bound to the link it was created on: tab ids mean nothing to another Firefox or extension instance.
  const bound = await waitForLink(LINK_WAIT_MS);
  const extCommand = <T = unknown>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = DEFAULT_TIMEOUT_MS) =>
    link === bound
      ? sendOn<T>(bound, cmd, args, timeoutMs)
      : Promise.reject(new Error(`${DISCONNECTED}; destroy and recreate this session after turning bp control back on`));
  const created = await extCommand<{ tabId: number; url: string }>("create", {});
  const owned: number[] = [created.tabId];
  let activeTab = created.tabId;
  let activeUrl = created.url || "about:blank";
  let closed = false;

  const ctxOf = (tab: number) => String(tab);
  const call = <T>(tab: number, fnDecl: string, args: unknown[] = [], timeoutMs?: number) =>
    extCommand<T>("exec", { tabId: tab, code: callCode(fnDecl, args) }, timeoutMs);
  const remember = (tab: number, url: unknown) => {
    if (typeof url === "string" && url && activeTab === tab) activeUrl = url;
  };

  /** Poll until the selector resolves to a visible element, like real-firefox's locateVisiblePoint. */
  async function locate(tab: number, selector: string, refMap: RefMap, timeoutMs: number) {
    const spec = resolveTargetSpec(selector, refMap, ctxOf(tab));
    const deadline = Date.now() + timeoutMs;
    let reason = "missing";
    while (Date.now() <= deadline) {
      const probe = await call<{ status: string }>(tab, FIND_FN, [spec]);
      if (probe.status === "ok") return spec;
      reason = probe.status;
      if (Date.now() + 100 > deadline) break;
      await sleep(100);
    }
    if (reason === "hidden") throw new Error(`Element "${selector}" is not visible.`);
    throw new Error(`Timeout waiting for "${selector}". The element may not exist or may be slow to appear.`);
  }

  async function typeInto(tab: number, selector: string, text: string, submit: boolean, refMap: RefMap, timeoutMs: number) {
    const spec = await locate(tab, selector, refMap, timeoutMs);
    remember(tab, await call<string>(tab, TYPE_FN, [spec, text, submit]));
  }

  async function ownedList(): Promise<Array<{ tabId: number; url: string; active: boolean }>> {
    const all = await extCommand<Array<{ tabId: number; url: string; active: boolean }>>("list", {});
    // Forget tabs the user closed by hand, so the last-tab guard and the fallback target stay right.
    for (const id of [...owned]) if (!all.some((t) => t.tabId === id)) owned.splice(owned.indexOf(id), 1);
    if (owned.length > 0 && !owned.includes(activeTab)) {
      activeTab = owned[0];
      activeUrl = all.find((t) => t.tabId === activeTab)?.url || activeUrl;
    }
    return owned.map((id) => all.find((t) => t.tabId === id)!);
  }

  return {
    kind: "firefox-ext",
    currentUrl: () => activeUrl,
    currentContext: () => ctxOf(activeTab),
    ownedContexts: () => new Set(owned.map(ctxOf)),

    async navigate(url: string) {
      const tab = activeTab;
      const res = await extCommand<{ url: string }>("navigate", { tabId: tab, url });
      remember(tab, res.url || url);
      return { url: res.url || url };
    },

    async navigateBack() {
      const tab = activeTab;
      const res = await extCommand<{ url: string }>("back", { tabId: tab });
      remember(tab, res.url);
      return { url: res.url };
    },

    async getText(selector?: string, refMap?: RefMap, timeoutMs = 5_000) {
      const tab = activeTab;
      if (!selector) {
        const info = await call<{ title: string; url: string; text: string }>(tab, IN_PAGE_PAGE_TEXT_FN);
        remember(tab, info.url);
        return info;
      }
      const spec = resolveTargetSpec(selector, refMap, ctxOf(tab));
      const deadline = Date.now() + timeoutMs;
      while (Date.now() <= deadline) {
        const found = await call<{ ok: boolean; title: string; url: string; text: string }>(tab, IN_PAGE_ELEMENT_TEXT_FN, [spec]);
        if (found.ok) {
          remember(tab, found.url);
          return { title: found.title, url: found.url, text: found.text };
        }
        if (Date.now() + 100 > deadline) break;
        await sleep(100);
      }
      throw new Error(`Timeout waiting for "${selector}". The element may not exist or may be slow to appear.`);
    },

    async snapshot(opts = {}): Promise<RealFirefoxSnapshotResult> {
      const tab = activeTab;
      const selector = opts.selector && opts.selector.trim() ? opts.selector.trim() : null;
      const res = await call<RealFirefoxSnapshotResult>(tab, IN_PAGE_SNAPSHOT_FN, [
        { interactive: opts.interactive ?? false, compact: opts.compact ?? false, maxDepth: opts.maxDepth ?? null, selector },
      ]);
      for (const entry of Object.values(res.refs)) entry.context = ctxOf(tab);
      remember(tab, res.url);
      return res;
    },

    async evaluate(script: string) {
      return extCommand("exec", { tabId: activeTab, code: script });
    },

    async click(selector, refMap, timeoutMs = 5_000) {
      const tab = activeTab;
      const spec = await locate(tab, selector, refMap, timeoutMs);
      remember(tab, await call<string>(tab, POINTER_FN, [spec, "click"]));
    },

    async hover(selector, refMap, timeoutMs = 5_000) {
      const tab = activeTab;
      const spec = await locate(tab, selector, refMap, timeoutMs);
      await call(tab, POINTER_FN, [spec, "hover"]);
    },

    async type(selector, text, submit, refMap, timeoutMs = 5_000) {
      await typeInto(activeTab, selector, text, submit, refMap, timeoutMs);
    },

    async fillForm(fields, refMap, timeoutMs = 5_000) {
      const tab = activeTab;
      for (const f of fields) await typeInto(tab, f.selector, f.value, false, refMap, timeoutMs);
    },

    async pressKey(key: string) {
      if (!key) throw new Error("Key must be a non-empty string");
      const parts = key === "+" ? ["+"] : key.split("+").filter(Boolean);
      const tab = activeTab;
      remember(tab, await call<string>(tab, KEY_FN, [parts.slice(0, -1), parts[parts.length - 1]]));
    },

    async scroll(opts = {}) {
      const tab = activeTab;
      const amount = opts.amount ?? 600;
      let dx = opts.dx ?? 0;
      let dy = opts.dy ?? 0;
      if (opts.dx === undefined && opts.dy === undefined) {
        const dir = opts.direction ?? "down";
        if (dir === "down") dy = amount;
        else if (dir === "up") dy = -amount;
        else if (dir === "right") dx = amount;
        else dx = -amount;
      }
      const spec = opts.selector ? await locate(tab, opts.selector, opts.refMap ?? {}, opts.timeoutMs ?? 5_000) : null;
      const after = await call<{ sx: number; sy: number }>(tab, SCROLL_FN, [spec, dx, dy]);
      return { deltaX: dx, deltaY: dy, scrollX: after.sx, scrollY: after.sy };
    },

    async waitFor(opts) {
      const tab = activeTab;
      const timeoutMs = opts.timeoutMs ?? 30_000;
      const state = opts.state ?? "visible";
      const deadline = Date.now() + timeoutMs;
      const spec = opts.selector ? resolveTargetSpec(opts.selector, opts.refMap ?? {}, ctxOf(tab)) : null;
      while (Date.now() <= deadline) {
        const ok = spec
          ? await call<boolean>(tab, IN_PAGE_WAIT_FN, [spec, state])
          : (await call<string>(tab, "() => document.readyState")) === "complete";
        if (ok) return;
        if (Date.now() + 100 > deadline) break;
        await sleep(100);
      }
      throw new Error(opts.selector ? `Timeout waiting for "${opts.selector}" to become ${state}.` : `Timeout waiting for page load (${timeoutMs}ms)`);
    },

    async screenshot(opts = {}) {
      const tab = activeTab;
      const size = opts.fullPage ? await call<{ w: number; h: number }>(tab, PAGE_SIZE_FN) : null;
      const res = await extCommand<{ dataUrl: string }>("capture", {
        tabId: tab,
        ...(size ? { rect: { x: 0, y: 0, width: size.w, height: size.h } } : {}),
      });
      const b64 = String(res.dataUrl ?? "").replace(/^data:image\/png;base64,/, "");
      if (!b64) throw new Error("Firefox tabs.captureTab returned no image data");
      return Buffer.from(b64, "base64");
    },

    async tabs(opts = {}) {
      const act = opts.action ?? "list";
      if (act === "new") {
        const t = await extCommand<{ tabId: number; url: string }>("create", opts.url ? { url: opts.url } : {});
        if (closed) {
          // The session was destroyed while this tab loaded: do not leave it behind.
          await extCommand("close", { tabId: t.tabId }, 5_000).catch(() => {});
          throw new Error("Session was destroyed while the new tab was opening");
        }
        owned.push(t.tabId);
        activeTab = t.tabId;
        activeUrl = t.url || opts.url || "about:blank";
        return { text: `Created new tab${opts.url ? ` at ${opts.url}` : ""}` };
      }
      const list = await ownedList();
      const items: RealFirefoxTabInfo[] = list.map((t, i) => ({
        index: i,
        context: ctxOf(t.tabId),
        url: redactInventoryUrl(t.url ?? ""),
        owned: true,
        active: t.tabId === activeTab,
      }));
      if (act === "list") {
        const lines = items.map((t) => `${t.index}: ${t.url}${t.active ? " [active]" : ""} (bp)`);
        return { text: `bp tabs (${items.length}):\n${lines.join("\n")}`, data: items };
      }
      const idx = opts.index ?? items.findIndex((t) => t.active);
      if (idx < 0 || idx >= list.length) {
        throw new Error(`Invalid tab index. Valid range: 0-${list.length - 1} (firefox-ext lists only tabs bp opened)`);
      }
      const chosen = list[idx];
      if (act === "switch") {
        activeTab = chosen.tabId;
        activeUrl = chosen.url || activeUrl;
        return { text: `Switched to tab ${idx}: ${redactInventoryUrl(activeUrl)}` };
      }
      if (act === "close") {
        if (owned.length <= 1) throw new Error("Cannot close the last bp-owned tab (use session_destroy to close the session)");
        await extCommand("close", { tabId: chosen.tabId });
        owned.splice(owned.indexOf(chosen.tabId), 1);
        if (activeTab === chosen.tabId) {
          activeTab = owned[0];
          activeUrl = (await ownedList()).find((t) => t.tabId === activeTab)?.url ?? activeUrl;
        }
        return { text: `Closed tab ${idx}` };
      }
      throw new Error(`Unknown action: ${String(act)}`);
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const tab of owned.splice(0)) {
        await extCommand("close", { tabId: tab }, 5_000).catch(() => {});
      }
    },
  };
}
