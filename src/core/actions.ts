import { promises as fs } from "node:fs";
import { sessionManager } from "./sessions.js";
import { storageManager } from "./storage.js";
import { getEnhancedSnapshot, getSnapshotStats } from "./snapshot.js";
import { getLocator, getSnapshotRoot, withFriendlyError } from "./locator.js";
import { redactInventoryUrl } from "./url.js";

/**
 * Normalize the `frame` argument to a string[] chain (outermost first), or
 * undefined for main-frame operations. Accepts a single string (one iframe)
 * or array of strings (nested iframes). This is the shared boundary for
 * iframe-aware actions — every action that supports `frame` should run its
 * input through this helper before passing to the locator helpers.
 */
function normalizeFrame(frame: unknown): string[] | undefined {
  if (frame === undefined || frame === null) return undefined;
  if (typeof frame === "string") return frame === "" ? undefined : [frame];
  if (Array.isArray(frame)) {
    const arr = frame.filter((v): v is string => typeof v === "string" && v !== "");
    return arr.length > 0 ? arr : undefined;
  }
  throw new Error(`frame must be a string or string[], got ${typeof frame}`);
}
import type { ElectronApplication } from "playwright";
import { defaultBrowserType, type ActionResult, type BrowserType, type BrowserSession } from "./types.js";

/**
 * Core actions: one async function per tool. Each returns an ActionResult or
 * throws an Error. These are framework-agnostic — the MCP server and the `bp`
 * CLI/daemon both call them. Behaviour is preserved verbatim from the original
 * MCP handlers (`src/index.ts`); only the success()/error() wrapping is removed
 * (the caller maps ActionResult → its own output, and catches throws).
 *
 * Note: zod defaults do not apply via the MCP SDK, so the explicit `?? default`
 * workarounds are preserved here exactly.
 */

// ---- Session management ----

/** Headless unless `headed` is set; `headless` still works as an explicit opt-in. Default: headless. */
function resolveHeadless(args: { headless?: boolean; headed?: boolean }): boolean {
  if (args.headed) return false;
  return args.headless ?? true;
}

function tauriSession(s: BrowserSession) {
  return s.type === "tauri" ? s.tauri : undefined;
}

/** Driver for the user's own Firefox: real-firefox (WebDriver BiDi) or firefox-ext (bp WebExtension). */
function realFirefoxSession(s: BrowserSession) {
  return s.type === "real-firefox" || s.type === "firefox-ext" || s.type === "remote-firefox" ? s.realFirefox : undefined;
}

function realChromeSession(s: BrowserSession) {
  return s.type === "real-chrome" || s.type === "remote-edge" || s.type === "remote-chrome" ? s.realChrome : undefined;
}

function realSafariSession(s: BrowserSession) {
  return s.type === "real-safari" ? s.realSafari : undefined;
}

function rejectRealFirefoxFrame(frame: string[] | undefined): void {
  if (frame && frame.length > 0) {
    throw new Error("iframe --frame scoping is not supported for real-firefox or firefox-ext sessions");
  }
}

function rejectRealSafariFrame(frame: string[] | undefined): void {
  if (frame && frame.length > 0) {
    throw new Error("iframe --frame scoping is not supported for real-safari sessions");
  }
}

function requirePageBacked(s: BrowserSession, action: string): void {
  if (s.type === "tauri") {
    throw new Error(`${action} is not supported for tauri sessions`);
  }
  if (s.type === "real-firefox" || s.type === "firefox-ext" || s.type === "real-safari" || s.type === "remote-firefox") {
    throw new Error(`${action} is not supported for ${s.type} sessions`);
  }
}

function frameNote(frame: string[] | undefined): string {
  return frame ? ` (in iframe ${frame.join(" >> ")})` : "";
}

async function retryAfterEscape<T>(s: BrowserSession, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    await s.page.keyboard.press("Escape").catch(() => {});
    return await action().catch(() => {
      throw error;
    });
  }
}

async function setFormControlValue(locator: ReturnType<typeof getLocator>, text: string, timeout: number): Promise<void> {
  await locator.waitFor({ state: "visible", timeout });
  await locator.evaluate((element, value) => {
    if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) {
      throw new Error("Target is not an input or textarea");
    }

    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (!setter) {
      throw new Error("Unable to set element value");
    }

    setter.call(element, value);
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }, text);
}

async function submitFromFocusedControl(locator: ReturnType<typeof getLocator>, timeout: number): Promise<void> {
  const token = `__browserplexSubmit_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const hasForm = await locator.evaluate((element, submitToken) => {
    const form = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.form : null;
    if (!form) return false;

    Object.defineProperty(window, submitToken, {
      value: false,
      writable: true,
      configurable: true,
    });
    form.addEventListener(
      "submit",
      () => {
        (window as unknown as Record<string, boolean>)[submitToken] = true;
      },
      { capture: true, once: true },
    );
    return true;
  }, token);

  await locator.press("Enter", { timeout });

  if (!hasForm) return;

  await new Promise((resolve) => setTimeout(resolve, 25));
  let submitted: boolean;
  try {
    submitted = await locator.evaluate(
      (element, submitToken) => {
        const state = (window as unknown as Record<string, boolean>)[submitToken] === true;
        delete (window as unknown as Record<string, boolean>)[submitToken];
        return state;
      },
      token,
      { timeout: 1000 },
    );
  } catch {
    return; // the control is gone: Enter submitted the form and the page navigated away
  }

  if (submitted) return;

  await locator.evaluate((element) => {
    const form = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.form : null;
    if (!form) return;

    if (typeof form.requestSubmit === "function") {
      form.requestSubmit();
      return;
    }

    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

export async function sessionCreate(args: {
  name: string;
  type?: BrowserType;
  headless?: boolean;
  headed?: boolean;
  // chromium-only process arguments (ignored for other types)
  browserArgs?: string[];
  // electron-only launch options (ignored for other types)
  electronArgs?: string[];
  executablePath?: string;
  cwd?: string;
  env?: Record<string, string>;
  appPath?: string;
  command?: string;
  args?: string[];
  windowTitle?: string;
  windowOwner?: string;
  startupTimeoutMs?: number;
  // real-firefox / real-chrome attachment options
  remoteDebuggingPort?: number;
  firefoxProfile?: string;
  firefoxApp?: string;
  chromeUserDataDir?: string;
  relaunch?: boolean;
  wsUrl?: string;
  // remote-edge: explicit SSH forward. No default binary, profile, or remote command.
  sshPath?: string;
  transportHost?: string;
  remotePort?: number;
  localPort?: number;
  // real-safari: loopback safaridriver. baseUrl is for tests.
  baseUrl?: string;
  safaridriverBin?: string;
  safariPort?: number;
}): Promise<ActionResult> {
  const browserType = args.type ?? defaultBrowserType();
  // All browser types default to headless; `headed` (or headless:false) opts into a visible window.
  // Electron always opens a real window regardless; real-firefox / real-chrome / firefox-ext attach to a running browser.
  const useHeadless =
    browserType === "electron" ||
    browserType === "real-firefox" ||
    browserType === "real-chrome" ||
    browserType === "remote-edge" ||
    browserType === "remote-chrome" ||
    browserType === "remote-firefox" ||
    browserType === "real-safari" ||
    browserType === "firefox-ext"
      ? false
      : resolveHeadless(args);
  const transportRequested = args.sshPath !== undefined || args.transportHost !== undefined
    || args.remotePort !== undefined || args.localPort !== undefined;
  if (browserType === "remote-edge" || browserType === "remote-chrome" || browserType === "remote-firefox") {
    if (!args.sshPath || !args.transportHost || args.remotePort === undefined || args.localPort === undefined) {
      throw new Error(`${browserType} requires --ssh-path, --transport-host, --remote-port, and --local-port`);
    }
    if (args.relaunch || args.chromeUserDataDir || args.firefoxProfile || args.firefoxApp || args.remoteDebuggingPort || args.wsUrl) {
      throw new Error(`${browserType} does not read a local profile, attach to local Chrome, or relaunch a browser`);
    }
  } else if (transportRequested) {
    throw new Error("ssh transport flags are only valid for --browser remote-edge, --browser remote-chrome, or --browser remote-firefox");
  }
  const launch =
    browserType === "chromium"
      ? { args: args.browserArgs }
      : browserType === "electron"
      ? { args: args.electronArgs, executablePath: args.executablePath, cwd: args.cwd, env: args.env }
      : browserType === "tauri"
      ? {
          appPath: args.appPath,
          command: args.command,
          args: args.args,
          cwd: args.cwd,
          env: args.env,
          windowTitle: args.windowTitle,
          windowOwner: args.windowOwner,
          startupTimeoutMs: args.startupTimeoutMs,
        }
      : browserType === "real-firefox"
      ? {
          port: args.remoteDebuggingPort,
          profileDir: args.firefoxProfile,
          firefoxApp: args.firefoxApp,
          relaunch: args.relaunch,
          wsUrl: args.wsUrl,
          startupTimeoutMs: args.startupTimeoutMs,
        }
      : browserType === "real-chrome"
      ? {
          port: args.remoteDebuggingPort,
          userDataDir: args.chromeUserDataDir,
          relaunch: args.relaunch,
          wsUrl: args.wsUrl,
          startupTimeoutMs: args.startupTimeoutMs,
        }
      : browserType === "remote-edge" || browserType === "remote-chrome" || browserType === "remote-firefox"
      ? {
          sshPath: args.sshPath!,
          host: args.transportHost!,
          remotePort: args.remotePort!,
          localPort: args.localPort!,
          startupTimeoutMs: args.startupTimeoutMs,
        }
      : browserType === "real-safari"
      ? {
          port: args.safariPort,
          baseUrl: args.baseUrl,
          safaridriverBin: args.safaridriverBin,
          startupTimeoutMs: args.startupTimeoutMs,
        }
      : undefined;
  if (browserType === "real-safari" && args.relaunch) {
    throw new Error("--relaunch is not supported for real-safari sessions (bp does not quit or relaunch Safari)");
  }
  const created = await sessionManager.create(args.name, browserType, useHeadless, launch);
  if (browserType === "firefox-ext") {
    return {
      text: `Created firefox-ext session '${args.name}' (a background tab in your Firefox, driven by the bp extension)`,
      data: { name: args.name, type: browserType },
    };
  }
  if (browserType === "real-firefox" && created.realFirefox?.kind === "real-firefox") {
    return {
      text:
        `Created real-firefox session '${args.name}' (attached to ${created.realFirefox.wsUrl})\n` +
        `Warning: real-firefox needs Firefox's remote-debugging port, which puts Firefox in robot mode ` +
        `(navigator.webdriver is true; Cloudflare and similar sites challenge or block it). ` +
        `Prefer --browser firefox-ext for your everyday Firefox.`,
      data: { name: args.name, type: browserType, wsUrl: created.realFirefox.wsUrl },
    };
  }
  if (browserType === "real-safari" && created.realSafari) {
    return {
      text:
        `Created real-safari session '${args.name}' (safaridriver at ${created.realSafari.baseUrl}). ` +
        `The automation window is isolated from your Safari profile. bp does not enable remote automation.`,
      data: { name: args.name, type: browserType, baseUrl: created.realSafari.baseUrl },
    };
  }
  if (browserType === "real-chrome" && created.realChrome) {
    return {
      text: `Created real-chrome session '${args.name}' (attached to ${created.realChrome.wsUrl})`,
      data: { name: args.name, type: browserType, wsUrl: created.realChrome.wsUrl },
    };
  }
  if (browserType === "remote-edge" && created.remoteEdge) {
    return {
      text: `Created remote-edge session '${args.name}' (CDP at ${created.remoteEdge.localWsUrl}). This mock path is not Windows acceptance.`,
      data: { name: args.name, type: browserType, wsUrl: created.remoteEdge.localWsUrl },
    };
  }
  if (browserType === "remote-firefox" && created.remoteFirefox) {
    return {
      text: `Created remote-firefox session '${args.name}' (BiDi at ${created.remoteFirefox.localWsUrl}). This mock path is not Windows acceptance.`,
      data: { name: args.name, type: browserType, wsUrl: created.remoteFirefox.localWsUrl },
    };
  }
  if (browserType === "remote-chrome" && created.remoteChrome) {
    const label = created.remoteChrome.browserLabel ? ` Browser label: ${created.remoteChrome.browserLabel}.` : "";
    return {
      text: `Created remote-chrome session '${args.name}' (CDP at ${created.remoteChrome.localWsUrl}).${label} This mock path is not Windows acceptance.`,
      data: { name: args.name, type: browserType, wsUrl: created.remoteChrome.localWsUrl, browserLabel: created.remoteChrome.browserLabel },
    };
  }
  return { text: `Created ${browserType} session '${args.name}'${useHeadless ? "" : " (headed)"}` };
}

/** Compact human duration, e.g. 45s, 12m, 3h05m, 2d04h. */
export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d${String(h % 24).padStart(2, "0")}h`;
}

export async function sessionList(): Promise<ActionResult> {
  const sessions = sessionManager.list();
  if (sessions.length === 0) {
    return { text: "No active sessions", data: [] };
  }
  const lines = sessions.map((s) => `- ${s.name} (${s.type}, idle ${formatDuration(s.idleMs)}): ${s.url}`);
  return { text: `Active sessions:\n${lines.join("\n")}`, data: sessions };
}

export async function sessionDestroy(args: { name: string }): Promise<ActionResult> {
  await sessionManager.destroy(args.name);
  return { text: `Destroyed session '${args.name}'` };
}

// ---- Storage ----

export async function storageSave(args: {
  session: string;
  domain: string;
  name?: string;
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  if (s.type === "real-firefox" || s.type === "real-chrome" || s.type === "real-safari" || s.type === "firefox-ext" || s.type === "remote-edge" || s.type === "remote-chrome" || s.type === "remote-firefox") {
    throw new Error(
      `storage_save is not supported for ${s.type} sessions (${s.type} never exports or stores cookies, storage state, or credentials)`,
    );
  }
  requirePageBacked(s, "storage_save");
  const storageName = args.name ?? "default";
  await storageManager.save(s.context, args.domain, storageName);
  return { text: `Saved session '${storageName}' for ${args.domain}` };
}

export async function storageLoad(args: {
  name: string;
  domain: string;
  storageName?: string;
  type?: BrowserType;
  headless?: boolean;
  headed?: boolean;
}): Promise<ActionResult> {
  const browserType = args.type ?? defaultBrowserType();
  if (browserType === "tauri") {
    throw new Error("storage_load is not supported for tauri sessions");
  }
  if (browserType === "real-firefox" || browserType === "real-chrome" || browserType === "real-safari" || browserType === "firefox-ext" || browserType === "remote-edge" || browserType === "remote-chrome" || browserType === "remote-firefox") {
    throw new Error(
      `storage_load is not supported for ${browserType} sessions (${browserType} never imports or stores cookies, storage state, or credentials)`,
    );
  }
  const storage = args.storageName ?? "default";
  const storageState = await storageManager.load(args.domain, storage);
  const useHeadless = resolveHeadless(args); // headless by default; --headed opts in
  await sessionManager.createWithStorage(args.name, browserType, useHeadless, storageState);
  return {
    text: `Created ${browserType} session '${args.name}' with stored session '${storage}' for ${args.domain}`,
  };
}

export async function storageList(args: { domain?: string }): Promise<ActionResult> {
  const sessions = await storageManager.list(args.domain);
  if (sessions.length === 0) {
    return {
      text: args.domain ? `No stored sessions for ${args.domain}` : "No stored sessions",
      data: [],
    };
  }
  const lines = sessions.map((s) => `- ${s.domain}/${s.name} (modified: ${s.modifiedAt})`);
  return { text: `Stored sessions:\n${lines.join("\n")}`, data: sessions };
}

export async function storageDelete(args: { domain: string; name?: string }): Promise<ActionResult> {
  const storageName = args.name ?? "default";
  await storageManager.delete(args.domain, storageName);
  return { text: `Deleted stored session '${storageName}' for ${args.domain}` };
}

export async function storageLock(args: { domain: string }): Promise<ActionResult> {
  const acquired = await storageManager.acquireLock(args.domain);
  if (!acquired) {
    throw new Error(`Failed to acquire lock for ${args.domain} - another process holds it`);
  }
  return { text: `Acquired lock for ${args.domain}` };
}

export async function storageUnlock(args: { domain: string }): Promise<ActionResult> {
  await storageManager.releaseLock(args.domain);
  return { text: `Released lock for ${args.domain}` };
}

// ---- Navigation ----

export async function browserNavigate(args: { session: string; url: string }): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const rf = realFirefoxSession(s);
  if (rf) {
    await rf.navigate(args.url);
    s.refMap = {};
    return { text: `Navigated to ${args.url}` };
  }
  const rs = realSafariSession(s);
  if (rs) {
    await rs.navigate(args.url);
    s.refMap = {};
    return { text: `Navigated to ${args.url}` };
  }
  requirePageBacked(s, "browser_navigate");
  await s.page.goto(args.url, { waitUntil: "domcontentloaded" });
  if (s.type === "real-chrome" || s.type === "remote-edge" || s.type === "remote-chrome") s.refMap = {};
  return { text: `Navigated to ${args.url}` };
}

export async function browserNavigateBack(args: { session: string }): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const rf = realFirefoxSession(s);
  if (rf) {
    const { url } = await rf.navigateBack();
    s.refMap = {};
    return { text: `Navigated back to ${url}` };
  }
  const rs = realSafariSession(s);
  if (rs) {
    const { url } = await rs.navigateBack();
    s.refMap = {};
    return { text: `Navigated back to ${url}` };
  }
  requirePageBacked(s, "browser_navigate_back");
  await s.page.goBack();
  if (s.type === "real-chrome" || s.type === "remote-edge" || s.type === "remote-chrome") s.refMap = {};
  return { text: `Navigated back to ${s.page.url()}` };
}

export async function browserText(args: {
  session: string;
  selector?: string;
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const t = args.timeout ?? 5000;
  const frame = normalizeFrame(args.frame);
  const rf = realFirefoxSession(s);
  if (rf) {
    rejectRealFirefoxFrame(frame);
    const res = await rf.getText(args.selector, s.refMap, t);
    return {
      text: res.text,
      data: { title: res.title, url: res.url, text: res.text },
    };
  }
  const rs = realSafariSession(s);
  if (rs) {
    rejectRealSafariFrame(frame);
    const res = await rs.getText(args.selector, s.refMap, t);
    return {
      text: res.text,
      data: { title: res.title, url: res.url, text: res.text },
    };
  }
  const tauri = tauriSession(s);
  if (tauri) {
    if (frame) {
      throw new Error("iframe --frame scoping is not supported for tauri sessions");
    }
    const expr = args.selector
      ? `(() => { const el = document.querySelector(${JSON.stringify(args.selector)}); if (!el) throw new Error("Selector not found"); return { title: document.title, url: location.href, text: (el.innerText || el.textContent || "").trim() }; })()`
      : `({ title: document.title, url: location.href, text: document.body ? (document.body.innerText || "").trim() : "" })`;
    const res = (await tauri.command({ command: "eval", expression: expr, timeoutMs: t })) as {
      title?: string;
      url?: string;
      text?: string;
    };
    const text = res.text ?? "";
    return { text, data: { title: res.title ?? "", url: res.url ?? "", text } };
  }
  const title = await s.page.title();
  const url = s.page.url();
  if (args.selector) {
    const locator = getLocator(s, args.selector, frame);
    const text = await withFriendlyError(args.selector, async () => {
      await locator.waitFor({ state: "attached", timeout: t });
      return (await locator.innerText({ timeout: t })).trim();
    });
    return { text, data: { title, url, text } };
  }
  const root = frame ? getSnapshotRoot(s, frame) : s.page.locator("body");
  const text = (await root.innerText({ timeout: t }).catch(() => "")).trim();
  return { text, data: { title, url, text } };
}

export async function browserSnapshot(args: {
  session: string;
  interactive?: boolean;
  compact?: boolean;
  maxDepth?: number;
  selector?: string;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const frame = normalizeFrame(args.frame);
  const rf = realFirefoxSession(s);
  if (rf) {
    rejectRealFirefoxFrame(frame);
    const snapshot = await rf.snapshot({
      interactive: args.interactive ?? false,
      compact: args.compact ?? false,
      maxDepth: args.maxDepth,
      selector: args.selector,
    });
    s.refMap = snapshot.refs;
    const stats = getSnapshotStats(snapshot.tree, snapshot.refs);
    return {
      text:
        `Page: ${snapshot.title}\nURL: ${snapshot.url}\n` +
        `Stats: ${stats.refs} refs, ${stats.interactive} interactive, ~${stats.tokens} tokens\n\n` +
        `${snapshot.tree}\n\n` +
        `Use refs like @e1, @e2 with browser_click, browser_type, etc.`,
      data: { title: snapshot.title, url: snapshot.url, stats },
    };
  }
  const rs = realSafariSession(s);
  if (rs) {
    rejectRealSafariFrame(frame);
    const snapshot = await rs.snapshot({
      interactive: args.interactive ?? false,
      compact: args.compact ?? false,
      maxDepth: args.maxDepth,
      selector: args.selector,
    });
    s.refMap = snapshot.refs;
    const stats = getSnapshotStats(snapshot.tree, snapshot.refs);
    return {
      text:
        `Page: ${snapshot.title}\nURL: ${snapshot.url}\n` +
        `Stats: ${stats.refs} refs, ${stats.interactive} interactive, ~${stats.tokens} tokens\n\n` +
        `${snapshot.tree}\n\n` +
        `Use refs like @e1, @e2 with browser_click, browser_type, etc.`,
      data: { title: snapshot.title, url: snapshot.url, stats },
    };
  }
  const tauri = tauriSession(s);
  if (tauri) {
    const result = await tauri.command({
      command: "eval",
      expression: `({
        title: document.title,
        href: location.href,
        text: document.body ? document.body.innerText : "",
      })`,
      timeoutMs: 5000,
    }) as { title?: string; href?: string; text?: string };
    const text = (result.text ?? "").slice(0, 12000);
    return {
      text: `Page: ${result.title ?? ""}\nURL: ${result.href ?? ""}\n\n${text}\n\nTauri snapshots are text-only in this version; ARIA refs are not available.`,
      data: { title: result.title, url: result.href, text },
    };
  }
  const title = await s.page.title();
  const url = s.page.url();

  // When --frame is set, the snapshot is scoped to the (possibly nested)
  // iframe chain. Refs generated here are NOT compatible with main-frame
  // clicks/types — callers should use CSS selectors with the same --frame
  // for follow-up interactions inside the same iframe.
  const rootLocator = frame ? getSnapshotRoot(s, frame) : undefined;
  const snapshot = await getEnhancedSnapshot(s.page, {
    interactive: args.interactive ?? false,
    compact: args.compact ?? false,
    maxDepth: args.maxDepth,
    selector: frame ? undefined : args.selector,
    rootLocator,
  });

  // Store refs in session for later use with click/type/etc. Refs are
  // role+name pairs, so the same refMap works for both main-frame and
  // iframe-scoped resolution — the caller selects scope by passing (or
  // omitting) --frame on the follow-up action. Caveat: a refMap populated
  // by an iframe snapshot will not resolve sensibly against the main page,
  // and vice versa — keep snapshot scope and action scope in sync.
  s.refMap = snapshot.refs;

  const stats = getSnapshotStats(snapshot.tree, snapshot.refs);
  const frameNote = frame ? ` (scoped to iframe chain: ${frame.join(" >> ")})` : "";

  return {
    text:
      `Page: ${title}\nURL: ${url}${frameNote}\n` +
      `Stats: ${stats.refs} refs, ${stats.interactive} interactive, ~${stats.tokens} tokens\n\n` +
      `${snapshot.tree}\n\n` +
      (frame
        ? `Use CSS selectors with --frame ${frame.map((f) => JSON.stringify(f)).join(" --frame ")} for clicks/types inside this iframe.`
        : `Use refs like @e1, @e2 with browser_click, browser_type, etc.`),
    data: { title, url, stats, frame },
  };
}

export async function browserTakeScreenshot(args: {
  session: string;
  fullPage?: boolean;
  maxDimension?: number;
  savePath?: string;
}): Promise<ActionResult> {
  if (args.savePath !== undefined && !args.savePath.startsWith("/")) {
    throw new Error("savePath must be an absolute path");
  }

  const s = sessionManager.getOrThrow(args.session);
  const tauri = tauriSession(s);
  if (tauri) {
    const rawBuffer = await tauri.screenshot(args.savePath);
    const base64 = rawBuffer.toString("base64");
    return {
      text: args.savePath ? `Saved screenshot to ${args.savePath}` : "",
      image: { base64, mimeType: "image/png" },
    };
  }
  const rf = realFirefoxSession(s);
  const rs = realSafariSession(s);
  const rawBuffer = rf
    ? await rf.screenshot({ fullPage: args.fullPage ?? false })
    : rs
    ? await rs.screenshot({ fullPage: args.fullPage ?? false })
    : await s.page.screenshot({ fullPage: args.fullPage ?? false });

  if (args.savePath) {
    await fs.writeFile(args.savePath, rawBuffer);
  }

  // Resize if needed to stay within LLM image limits. `sharp` is an OPTIONAL dependency (it's a
  // heavy native module) — loaded lazily; if it isn't installed we return the un-resized PNG.
  const maxDim = args.maxDimension ?? 1280;
  let buffer = rawBuffer;
  try {
    const { default: sharp } = await import("sharp");
    const metadata = await sharp(rawBuffer).metadata();
    if (metadata.width && metadata.height) {
      const maxSide = Math.max(metadata.width, metadata.height);
      if (maxSide > maxDim) {
        buffer = await sharp(rawBuffer)
          .resize(maxDim, maxDim, { fit: "inside", withoutEnlargement: true })
          .png()
          .toBuffer();
      }
    }
  } catch {
    // sharp not installed → skip resize, return the full-size screenshot.
    // Install sharp (`npm i sharp`) to enable auto-resize for LLM image limits.
  }

  const base64 = buffer.toString("base64");
  // text is set only when savePath was written; the adapter emits the text block
  // before the image block (preserving the original content[0]=text, content[1]=image).
  return {
    text: args.savePath ? `Saved screenshot to ${args.savePath}` : "",
    image: { base64, mimeType: "image/png" },
  };
}

// ---- Interaction ----

export async function browserClick(args: {
  session: string;
  selector: string;
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const t = args.timeout ?? 5000;
  const frame = normalizeFrame(args.frame);
  const rf = realFirefoxSession(s);
  if (rf) {
    rejectRealFirefoxFrame(frame);
    await rf.click(args.selector, s.refMap, t);
    return { text: `Clicked '${args.selector}'` };
  }
  const rs = realSafariSession(s);
  if (rs) {
    rejectRealSafariFrame(frame);
    await rs.click(args.selector, s.refMap, t);
    return { text: `Clicked '${args.selector}'` };
  }
  const tauri = tauriSession(s);
  if (tauri) {
    await tauri.command({ command: "click", selector: args.selector, timeoutMs: t });
    return { text: `Clicked '${args.selector}'` };
  }
  const locator = getLocator(s, args.selector, frame);
  await withFriendlyError(args.selector, () => retryAfterEscape(s, () => locator.click({ timeout: t })));
  return { text: `Clicked '${args.selector}'${frameNote(frame)}` };
}

export async function browserType(args: {
  session: string;
  selector: string;
  text: string;
  submit?: boolean;
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const t = args.timeout ?? 5000;
  const frame = normalizeFrame(args.frame);
  const rf = realFirefoxSession(s);
  if (rf) {
    rejectRealFirefoxFrame(frame);
    await rf.type(args.selector, args.text, Boolean(args.submit), s.refMap, t);
    return { text: `Typed into '${args.selector}'${args.submit ? " and submitted" : ""}` };
  }
  const rs = realSafariSession(s);
  if (rs) {
    rejectRealSafariFrame(frame);
    await rs.type(args.selector, args.text, Boolean(args.submit), s.refMap, t);
    return { text: `Typed into '${args.selector}'${args.submit ? " and submitted" : ""}` };
  }
  const tauri = tauriSession(s);
  if (tauri) {
    await tauri.command({ command: "type", selector: args.selector, text: args.text, timeoutMs: t });
    if (args.submit) {
      await tauri.command({ command: "eval", expression: "document.activeElement && document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))", timeoutMs: t });
    }
    return { text: `Typed into '${args.selector}'${args.submit ? " and submitted" : ""}` };
  }
  const locator = getLocator(s, args.selector, frame);
  await withFriendlyError(args.selector, async () => {
    await retryAfterEscape(s, () => setFormControlValue(locator, args.text, t));
    if (args.submit) {
      await submitFromFocusedControl(locator, t);
    }
  });
  return {
    text: `Typed into '${args.selector}'${args.submit ? " and submitted" : ""}${frameNote(frame)}`,
  };
}

export async function browserPressKey(args: { session: string; key: string }): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const rf = realFirefoxSession(s);
  if (rf) {
    await rf.pressKey(args.key);
    return { text: `Pressed '${args.key}'` };
  }
  const rs = realSafariSession(s);
  if (rs) {
    await rs.pressKey(args.key);
    return { text: `Pressed '${args.key}'` };
  }
  requirePageBacked(s, "browser_press_key");
  // keyboard.press dispatches at the page level, not at an element — so it
  // operates on whichever element currently has focus (which can be inside
  // an iframe if the previous click/type was iframe-scoped). No --frame
  // plumbing needed here; users sequence press after an iframe click/type
  // and the keypress lands on the focused element regardless of frame.
  await s.page.keyboard.press(args.key);
  return { text: `Pressed '${args.key}'` };
}

export async function browserHover(args: {
  session: string;
  selector: string;
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const t = args.timeout ?? 5000;
  const frame = normalizeFrame(args.frame);
  const rf = realFirefoxSession(s);
  if (rf) {
    rejectRealFirefoxFrame(frame);
    await rf.hover(args.selector, s.refMap, t);
    return { text: `Hovering over '${args.selector}'` };
  }
  const rs = realSafariSession(s);
  if (rs) {
    rejectRealSafariFrame(frame);
    await rs.hover(args.selector, s.refMap, t);
    return { text: `Hovering over '${args.selector}'` };
  }
  requirePageBacked(s, "browser_hover");
  const locator = getLocator(s, args.selector, frame);
  await withFriendlyError(args.selector, () => locator.hover({ timeout: t }));
  return { text: `Hovering over '${args.selector}'${frame ? ` (in iframe ${frame.join(" >> ")})` : ""}` };
}

const SCROLL_DIRECTIONS = ["up", "down", "left", "right"] as const;
export type ScrollDirection = (typeof SCROLL_DIRECTIONS)[number];

export async function browserScroll(args: {
  session: string;
  direction?: string;
  amount?: number;
  dx?: number;
  dy?: number;
  selector?: string;
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const dir = (args.direction ?? "down") as ScrollDirection;
  if (!SCROLL_DIRECTIONS.includes(dir)) {
    throw new Error(`direction must be one of ${SCROLL_DIRECTIONS.join("|")}, got: ${args.direction}`);
  }
  const amount = args.amount ?? 600;
  const t = args.timeout ?? 5000;
  const frame = normalizeFrame(args.frame);
  const rf = realFirefoxSession(s);
  if (rf) {
    rejectRealFirefoxFrame(frame);
    const res = await rf.scroll({
      direction: dir,
      amount,
      dx: args.dx,
      dy: args.dy,
      selector: args.selector,
      refMap: s.refMap,
      timeoutMs: t,
    });
    return {
      text: `Scrolled (${res.deltaX}, ${res.deltaY}) to (${res.scrollX}, ${res.scrollY})`,
      data: res,
    };
  }
  const rs = realSafariSession(s);
  if (rs) {
    rejectRealSafariFrame(frame);
    const res = await rs.scroll({
      direction: dir,
      amount,
      dx: args.dx,
      dy: args.dy,
      selector: args.selector,
      refMap: s.refMap,
      timeoutMs: t,
    });
    return {
      text: `Scrolled (${res.deltaX}, ${res.deltaY}) to (${res.scrollX}, ${res.scrollY})`,
      data: res,
    };
  }
  requirePageBacked(s, "browser_scroll");
  let deltaX = args.dx ?? 0;
  let deltaY = args.dy ?? 0;
  if (args.dx === undefined && args.dy === undefined) {
    if (dir === "down") deltaY = amount;
    else if (dir === "up") deltaY = -amount;
    else if (dir === "right") deltaX = amount;
    else if (dir === "left") deltaX = -amount;
  }
  if (args.selector) {
    const locator = getLocator(s, args.selector, frame);
    await withFriendlyError(args.selector, () => locator.hover({ timeout: t }));
  }
  const readWindowScroll = () =>
    s.page.evaluate(() => ({ scrollX: window.scrollX, scrollY: window.scrollY }));
  const beforePos = s.type === "real-chrome" || s.type === "remote-edge" || s.type === "remote-chrome" ? await readWindowScroll() : undefined;
  await s.page.mouse.wheel(deltaX, deltaY);
  let pos = await readWindowScroll();
  if (
    (s.type === "real-chrome" || s.type === "remote-edge" || s.type === "remote-chrome") &&
    beforePos &&
    !args.selector &&
    (deltaX !== 0 || deltaY !== 0)
  ) {
    // Stock Chrome uses threaded/smooth compositor scrolling by default; wait briefly for
    // Blink's scroll offset to advance and settle before reporting the final coordinates.
    let prev = pos;
    let moved = pos.scrollX !== beforePos.scrollX || pos.scrollY !== beforePos.scrollY;
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 30));
      pos = await readWindowScroll();
      if (pos.scrollX !== beforePos.scrollX || pos.scrollY !== beforePos.scrollY) {
        if (moved && pos.scrollX === prev.scrollX && pos.scrollY === prev.scrollY) {
          break;
        }
        moved = true;
      }
      prev = pos;
    }
  }
  return {
    text: `Scrolled (${deltaX}, ${deltaY}) to (${pos.scrollX}, ${pos.scrollY})${frameNote(frame)}`,
    data: { deltaX, deltaY, scrollX: pos.scrollX, scrollY: pos.scrollY },
  };
}

export async function browserDrag(args: {
  session: string;
  sourceSelector: string;
  targetSelector: string;
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  requirePageBacked(s, "browser_drag");
  const t = args.timeout ?? 5000;
  // Drag both source and target inside the same iframe chain. Cross-frame
  // drags aren't supported here — that's an unusual UX and the browser's
  // own drag handlers usually can't span frames anyway.
  const frame = normalizeFrame(args.frame);
  const sourceLocator = getLocator(s, args.sourceSelector, frame);
  const targetLocator = getLocator(s, args.targetSelector, frame);
  await withFriendlyError(args.sourceSelector, () => sourceLocator.dragTo(targetLocator, { timeout: t }));
  return { text: `Dragged '${args.sourceSelector}' to '${args.targetSelector}'` };
}

export async function browserSelectOption(args: {
  session: string;
  selector: string;
  value?: string;
  label?: string;
  index?: number;
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  requirePageBacked(s, "browser_select_option");
  const t = args.timeout ?? 5000;
  const frame = normalizeFrame(args.frame);
  const locator = getLocator(s, args.selector, frame);
  const selected = await withFriendlyError(args.selector, async () => {
    if (args.value !== undefined) {
      return locator.selectOption({ value: args.value }, { timeout: t });
    } else if (args.label !== undefined) {
      return locator.selectOption({ label: args.label }, { timeout: t });
    } else if (args.index !== undefined) {
      return locator.selectOption({ index: args.index }, { timeout: t });
    }
    throw new Error("Must provide value, label, or index");
  });
  return { text: `Selected option(s): ${selected.join(", ")}` };
}

export async function browserFileUpload(args: {
  session: string;
  selector: string;
  files: string[];
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const t = args.timeout ?? 5000;
  const frame = normalizeFrame(args.frame);
  if (s.type === "remote-firefox") {
    throw new Error("browser_file_upload is not supported for remote-firefox sessions (no remote file transport)");
  }
  if (s.type === "real-firefox" && s.realFirefox?.kind === "real-firefox") {
    rejectRealFirefoxFrame(frame);
    await s.realFirefox.upload(args.selector, args.files, s.refMap, t);
  } else {
    requirePageBacked(s, "browser_file_upload");
    const locator = getLocator(s, args.selector, frame);
    await withFriendlyError(args.selector, () => locator.setInputFiles(args.files, { timeout: t }));
  }
  return { text: `Uploaded ${args.files.length} file(s) to '${args.selector}'` };
}

export async function browserFillForm(args: {
  session: string;
  fields: Array<{ selector: string; value: string }>;
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const t = args.timeout ?? 5000;
  const frame = normalizeFrame(args.frame);
  const rf = realFirefoxSession(s);
  if (rf) {
    rejectRealFirefoxFrame(frame);
    await rf.fillForm(args.fields, s.refMap, t);
    return { text: `Filled ${args.fields.length} form field(s)` };
  }
  const rs = realSafariSession(s);
  if (rs) {
    rejectRealSafariFrame(frame);
    await rs.fillForm(args.fields, s.refMap, t);
    return { text: `Filled ${args.fields.length} form field(s)` };
  }
  requirePageBacked(s, "browser_fill_form");
  // All fields share the same iframe scope — typical for multi-field forms
  // inside one Stripe Elements iframe or one embedded checkout. For a cross-
  // frame fill, call browser_fill_form once per frame.
  for (const field of args.fields) {
    const locator = getLocator(s, field.selector, frame);
    await retryAfterEscape(s, () => setFormControlValue(locator, field.value, t));
  }
  return {
    text: `Filled ${args.fields.length} form field(s)${frameNote(frame)}`,
  };
}

export async function browserHandleDialog(args: {
  session: string;
  action: "accept" | "dismiss";
  promptText?: string;
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  requirePageBacked(s, "browser_handle_dialog");
  s.page.once("dialog", async (dialog) => {
    if (args.action === "accept") {
      await dialog.accept(args.promptText);
    } else {
      await dialog.dismiss();
    }
  });
  return {
    text: `Dialog handler set to ${args.action}${args.promptText ? ` with text '${args.promptText}'` : ""}`,
  };
}

// ---- Utilities ----

export async function browserWaitFor(args: {
  session: string;
  selector?: string;
  state?: "attached" | "detached" | "visible" | "hidden";
  timeout?: number;
  frame?: string | string[];
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const waitState = args.state ?? "visible";
  const t = args.timeout ?? 30000;
  const frame = normalizeFrame(args.frame);
  const rf = realFirefoxSession(s);
  if (rf) {
    rejectRealFirefoxFrame(frame);
    await rf.waitFor({
      selector: args.selector,
      state: waitState,
      refMap: s.refMap,
      timeoutMs: t,
    });
    return {
      text: args.selector ? `Element '${args.selector}' is ${waitState}` : "Page load complete",
    };
  }
  const rs = realSafariSession(s);
  if (rs) {
    rejectRealSafariFrame(frame);
    await rs.waitFor({
      selector: args.selector,
      state: waitState,
      refMap: s.refMap,
      timeoutMs: t,
    });
    return {
      text: args.selector ? `Element '${args.selector}' is ${waitState}` : "Page load complete",
    };
  }
  const tauri = tauriSession(s);
  if (tauri) {
    if (!args.selector) {
      return { text: "Tauri automation agent is connected" };
    }
    if (waitState !== "attached" && waitState !== "visible") {
      throw new Error(`tauri wait supports only attached/visible selectors, got ${waitState}`);
    }
    await tauri.command({ command: "waitFor", selector: args.selector, timeoutMs: t });
    return { text: `Element '${args.selector}' is ${waitState}` };
  }
  return withFriendlyError(args.selector ?? "page", async () => {
    if (args.selector) {
      const locator = getLocator(s, args.selector, frame);
      await locator.waitFor({ state: waitState, timeout: t });
      return { text: `Element '${args.selector}' is ${waitState}${frame ? ` (in iframe ${frame.join(" >> ")})` : ""}` };
    }
    await s.page.waitForLoadState("networkidle", { timeout: t });
    return { text: "Page load complete" };
  });
}

export async function browserEvaluate(args: { session: string; script: string }): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const rf = realFirefoxSession(s);
  if (rf) {
    const result = await rf.evaluate(args.script);
    return { text: JSON.stringify(result, null, 2) as string, data: result };
  }
  const rs = realSafariSession(s);
  if (rs) {
    const result = await rs.evaluate(args.script);
    return { text: JSON.stringify(result, null, 2) as string, data: result };
  }
  const tauri = tauriSession(s);
  if (tauri) {
    const result = await tauri.command({ command: "eval", expression: args.script, timeoutMs: 5000 });
    return { text: JSON.stringify(result ?? null, null, 2), data: result };
  }
  const result = await s.page.evaluate(args.script);
  // Preserve original formatting verbatim (incl. undefined-result behaviour).
  return { text: JSON.stringify(result, null, 2) as string, data: result };
}

// Run JavaScript in the Electron MAIN process (electron sessions only). The script body is
// evaluated with the Electron module bound to `electron` — e.g. stub native dialogs:
//   `electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ['/x.mp4'] });`
// Same trust model as browser_evaluate, but with full Node/Electron (main) power.
export async function electronEvaluate(args: { session: string; script: string }): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  requirePageBacked(s, "electron_evaluate");
  if (s.type === "real-chrome" || s.type === "remote-edge" || s.type === "remote-chrome") {
    throw new Error(`electron_evaluate is not supported for ${s.type} sessions`);
  }
  if (s.type !== "electron") {
    throw new Error(`Session '${args.session}' is not an electron session (type: ${s.type})`);
  }
  const app = s.browser as ElectronApplication;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function("electron", args.script) as (electron: unknown) => unknown;
  const result = await app.evaluate(fn as never);
  return { text: JSON.stringify(result ?? null, null, 2), data: result };
}

export async function browserResize(args: {
  session: string;
  width: number;
  height: number;
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const rs = realSafariSession(s);
  if (rs) {
    await rs.resize(args.width, args.height);
    return { text: `Resized automation window to ${args.width}x${args.height}` };
  }
  requirePageBacked(s, "browser_resize");
  if (s.type === "real-chrome") {
    throw new Error(
      "browser_resize is not supported for real-chrome sessions (refusing to resize the user's Chrome window)",
    );
  }
  if (s.type === "remote-edge" || s.type === "remote-chrome") {
    throw new Error(
      `browser_resize is not supported for ${s.type} sessions (refusing to resize the remote browser window)`,
    );
  }
  await s.page.setViewportSize({ width: args.width, height: args.height });
  return { text: `Resized viewport to ${args.width}x${args.height}` };
}

const COLOR_SCHEMES = ["dark", "light", "no-preference", "system"] as const;
export type ColorSchemeArg = (typeof COLOR_SCHEMES)[number];

// Change prefers-color-scheme on the session's current page in place (no new context, no
// navigation). "system" passes null, which removes the emulation so the page follows the OS.
export async function browserEmulateMedia(args: {
  session: string;
  colorScheme: string;
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  requirePageBacked(s, "browser_emulate_media");
  if (!COLOR_SCHEMES.includes(args.colorScheme as ColorSchemeArg)) {
    throw new Error(`colorScheme must be one of ${COLOR_SCHEMES.join("|")}, got: ${args.colorScheme}`);
  }
  const scheme = args.colorScheme === "system" ? null : (args.colorScheme as "dark" | "light" | "no-preference");
  await s.page.emulateMedia({ colorScheme: scheme });
  return { text: `Emulated prefers-color-scheme: ${args.colorScheme}` };
}

export async function browserConsoleMessages(args: {
  session: string;
  clear?: boolean;
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  if (s.type === "tauri" || s.type === "firefox-ext" || s.type === "real-safari") {
    throw new Error(`browser_console_messages is not supported for ${s.type} sessions`);
  }
  const messages = [...s.consoleMessages];
  if (args.clear) {
    s.consoleMessages.length = 0;
  }
  if (messages.length === 0) {
    return { text: "No console messages", data: [] };
  }
  const lines = messages.map((m) => `[${m.type}] ${m.text}`);
  return { text: `Console messages (${messages.length}):\n${lines.join("\n")}`, data: messages };
}

export async function browserNetworkRequests(args: {
  session: string;
  clear?: boolean;
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  if (s.type === "tauri" || s.type === "firefox-ext" || s.type === "real-safari") {
    throw new Error(`browser_network_requests is not supported for ${s.type} sessions`);
  }
  const requests = [...s.networkRequests];
  if (args.clear) {
    s.networkRequests.length = 0;
  }
  if (requests.length === 0) {
    return { text: "No network requests", data: [] };
  }
  const lines = requests.map((r) => `${r.method} ${r.url} ${r.status ?? "pending"}`);
  return { text: `Network requests (${requests.length}):\n${lines.join("\n")}`, data: requests };
}

function publicDownload(record: BrowserSession["downloads"][number]) {
  return {
    id: record.id,
    suggestedFilename: record.suggestedFilename,
    url: record.url,
    createdAt: record.createdAt,
    savedPath: record.savedPath,
  };
}

export async function browserDownloads(args: {
  session: string;
  clear?: boolean;
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  requirePageBacked(s, "browser_downloads");
  if (s.type === "real-chrome") {
    throw new Error(
      "browser_downloads is not supported for real-chrome sessions (real-chrome leaves Chrome's native download settings untouched)",
    );
  }
  if (s.type === "remote-edge" || s.type === "remote-chrome") {
    throw new Error(`browser_downloads is not supported for ${s.type} sessions`);
  }
  const downloads = [...s.downloads];
  if (args.clear) {
    s.downloads.length = 0;
  }
  if (downloads.length === 0) {
    return { text: "No downloads", data: [] };
  }
  const publicRecords = downloads.map(publicDownload);
  const lines = publicRecords.map((d) =>
    `${d.id} ${d.suggestedFilename}${d.savedPath ? ` -> ${d.savedPath}` : ""}`,
  );
  return { text: `Downloads (${downloads.length}):\n${lines.join("\n")}`, data: publicRecords };
}

export async function browserSaveDownload(args: {
  session: string;
  id?: string;
  savePath: string;
}): Promise<ActionResult> {
  if (!args.savePath.startsWith("/")) {
    throw new Error("savePath must be an absolute path");
  }
  const s = sessionManager.getOrThrow(args.session);
  requirePageBacked(s, "browser_save_download");
  if (s.type === "real-chrome") {
    throw new Error(
      "browser_save_download is not supported for real-chrome sessions (real-chrome leaves Chrome's native download settings untouched)",
    );
  }
  if (s.type === "remote-edge" || s.type === "remote-chrome") {
    throw new Error(`browser_save_download is not supported for ${s.type} sessions`);
  }
  const record = args.id
    ? s.downloads.find((download) => download.id === args.id)
    : s.downloads.at(-1);
  if (!record) {
    throw new Error(args.id ? `Download '${args.id}' not found` : "No downloads");
  }
  await record.download.saveAs(args.savePath);
  record.savedPath = args.savePath;
  return {
    text: `Saved download '${record.id}' (${record.suggestedFilename}) to ${args.savePath}`,
    data: publicDownload(record),
  };
}

export async function browserTabs(args: {
  session: string;
  action?: "list" | "new" | "switch" | "close";
  index?: number;
  url?: string;
}): Promise<ActionResult> {
  const s = sessionManager.getOrThrow(args.session);
  const rf = realFirefoxSession(s);
  if (rf) {
    const res = await rf.tabs({ action: args.action, index: args.index, url: args.url });
    if (args.action && args.action !== "list") {
      s.refMap = {};
    }
    return res;
  }
  const rs = realSafariSession(s);
  if (rs) {
    const res = await rs.tabs({ action: args.action, index: args.index, url: args.url });
    if (args.action && args.action !== "list") {
      s.refMap = {};
    }
    return res;
  }
  const rc = realChromeSession(s);
  if (rc) {
    const res = await rc.tabs({ action: args.action, index: args.index, url: args.url });
    s.page = rc.currentPage();
    if (args.action && args.action !== "list") {
      s.refMap = {};
    }
    return res;
  }
  requirePageBacked(s, "browser_tabs");
  const pages = s.context.pages();
  const act = args.action ?? "list";

  if (act === "list") {
    const listed = pages.map((p, i) => ({ index: i, url: redactInventoryUrl(p.url()) }));
    const tabs = listed.map((t) => `${t.index}: ${t.url}`);
    return {
      text: `Tabs (${pages.length}):\n${tabs.join("\n")}`,
      data: listed,
    };
  } else if (act === "new") {
    const newPage = await s.context.newPage();
    if (args.url) {
      await newPage.goto(args.url);
    }
    s.page = newPage;
    return { text: `Created new tab${args.url ? ` at ${args.url}` : ""}` };
  } else if (act === "switch") {
    if (args.index === undefined || args.index < 0 || args.index >= pages.length) {
      throw new Error(`Invalid tab index. Valid range: 0-${pages.length - 1}`);
    }
    s.page = pages[args.index];
    return { text: `Switched to tab ${args.index}: ${redactInventoryUrl(s.page.url())}` };
  } else if (act === "close") {
    if (pages.length === 1) {
      throw new Error("Cannot close the last tab");
    }
    const closeIndex = args.index ?? pages.indexOf(s.page);
    if (closeIndex < 0 || closeIndex >= pages.length) {
      throw new Error(`Invalid tab index. Valid range: 0-${pages.length - 1}`);
    }
    await pages[closeIndex].close();
    if (s.page === pages[closeIndex]) {
      s.page = s.context.pages()[0];
    }
    return { text: `Closed tab ${closeIndex}` };
  }
  throw new Error(`Unknown action: ${act}`);
}
