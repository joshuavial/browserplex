import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { redactInventoryUrl } from "./url.js";
import type { ConsoleMessage, NetworkRequest } from "./types.js";

export const DEFAULT_CHROME_APP_MAC = "/Applications/Google Chrome.app";
export const DEFAULT_CDP_PORT = 9222;
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;

export interface RealChromeLaunchOptions {
  /** Session name (used in actionable error hints). */
  sessionName?: string;
  /** Explicit CDP port on 127.0.0.1 (e.g. 9222). */
  port?: number;
  /** Explicit ws://127.0.0.1:<port>/devtools/browser/... URL (primarily for tests). */
  wsUrl?: string;
  /** Explicit Chrome user data directory containing DevToolsActivePort. */
  userDataDir?: string;
  /** Rejected if true: real-chrome never quits or relaunches Chrome. */
  relaunch?: boolean;
  /** Connection wait budget in milliseconds (includes waiting for user "Allow" dialog). */
  startupTimeoutMs?: number;
}

export interface RealChromeHooks {
  consoleMessages?: ConsoleMessage[];
  networkRequests?: NetworkRequest[];
  onActivePageChange?: (page: Page) => void;
}

export interface RealChromeDeps {
  /** Override default Chrome user data directory (for tests). */
  defaultUserDataDir?: string;
  /** Override HTTP fetch for `http://127.0.0.1:<port>/json/version` (for tests). */
  fetchJsonVersion?: (url: string, timeoutMs: number) => Promise<{ status: number; body: string }>;
  /** Override Playwright's `chromium.connectOverCDP` (receives the local loopback filter proxy wsUrl). */
  connectOverCDP?: (wsUrl: string, options: { timeout: number }) => Promise<Browser>;
}

export interface RealChromeTabInfo {
  index: number;
  targetId: string;
  url: string;
  owned: boolean;
  active: boolean;
}

export interface RealChromeSession {
  kind: "real-chrome";
  wsUrl: string;
  browser: Browser;
  context: BrowserContext;
  currentPage: () => Page;
  currentUrl: () => string;
  ownedTargetIds: () => ReadonlySet<string>;
  tabs(options?: {
    action?: "list" | "new" | "switch" | "close";
    index?: number;
    url?: string;
  }): Promise<{ text: string; data?: RealChromeTabInfo[] }>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Injected into every frame of bp-owned background tabs so clicks, form submits, and
 * scripted `window.open()` calls never spawn a foreground Chrome window/tab or steal focus.
 */
const OWNED_TAB_POPUP_GUARD_SCRIPT = `(() => {
  if (window.__browserplexRealChromePopupGuardInstalled) return;
  Object.defineProperty(window, "__browserplexRealChromePopupGuardInstalled", {
    value: true,
    configurable: false,
    enumerable: false,
    writable: false,
  });

  // window.open() is blocked unless it names a target inside this tab (_self/_parent/_top or an
  // existing frame). No target or "" means a new tab, so it stays blocked.
  const nativeOpen = window.open;
  const guardedOpen = function (url, target) {
    if (target != null && String(target) !== "" && isSameTabTarget(target)) {
      return nativeOpen.apply(window, arguments);
    }
    return null;
  };
  try {
    Object.defineProperty(window, "open", {
      value: guardedOpen,
      writable: true,
      configurable: true,
    });
  } catch {
    window.open = guardedOpen;
  }

  const isSameTabTarget = (t) => {
    if (!t) return true;
    const lower = String(t).toLowerCase();
    if (lower === "_self" || lower === "_parent" || lower === "_top") return true;
    if (lower === "_blank") return false;
    // Frame element name attributes stay readable for cross-origin frames (e.g. a payment iframe).
    try {
      for (const el of document.querySelectorAll("iframe[name], frame[name]")) {
        if (el.getAttribute("name") === t) return true;
      }
    } catch {}
    try {
      for (let i = 0; i < window.frames.length; i++) {
        if (window.frames[i] && window.frames[i].name === t) return true;
      }
    } catch {}
    return false;
  };

  const coerceBaseTargets = () => {
    try {
      for (const base of document.querySelectorAll("base[target]")) {
        if (!isSameTabTarget(base.getAttribute("target"))) {
          base.setAttribute("target", "_self");
        }
      }
    } catch {}
  };

  // Page onsubmit handlers run after capture and can set target/_blank then.
  // A bubble listener armed before that phase rewrites the final target.
  const coerceSubmissionTarget = (form, submitter) => {
    coerceBaseTargets();
    if (form && typeof form.getAttribute === "function" && !isSameTabTarget(form.getAttribute("target"))) {
      form.setAttribute("target", "_self");
    }
    if (
      submitter &&
      typeof submitter.getAttribute === "function" &&
      !isSameTabTarget(submitter.getAttribute("formtarget"))
    ) {
      submitter.setAttribute("formtarget", "_self");
    }
  };

  const armedForms = new WeakSet();
  const armForm = (form) => {
    if (!form || typeof form.addEventListener !== "function" || armedForms.has(form)) return;
    try {
      form.addEventListener(
        "submit",
        (ev) => {
          coerceSubmissionTarget(form, ev.submitter);
        },
        false,
      );
      armedForms.add(form);
    } catch {}
  };

  window.addEventListener(
    "click",
    (ev) => {
      coerceBaseTargets();
      const path = typeof ev.composedPath === "function" ? ev.composedPath() : [ev.target];
      for (const node of path) {
        if (node && typeof node.tagName === "string") {
          const tag = node.tagName.toUpperCase();
          if ((tag === "A" || tag === "AREA") && !isSameTabTarget(node.getAttribute("target"))) {
            node.setAttribute("target", "_self");
          }
          // Submit controls: click is composed, so this also covers forms inside shadow roots,
          // whose submit event never reaches the window listener below.
          const form = node.form;
          if (tag === "FORM") armForm(node);
          if ((tag === "BUTTON" || tag === "INPUT") && form && typeof form.getAttribute === "function") {
            armForm(form);
            if (!isSameTabTarget(form.getAttribute("target"))) form.setAttribute("target", "_self");
            if (!isSameTabTarget(node.getAttribute("formtarget"))) node.setAttribute("formtarget", "_self");
          }
        }
      }
    },
    true,
  );

  // Enter in a form with no submit button submits without a click; keydown is composed, so this
  // reaches forms inside shadow roots too.
  window.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key !== "Enter") return;
      coerceBaseTargets();
      const path = typeof ev.composedPath === "function" ? ev.composedPath() : [ev.target];
      const form = path[0] && path[0].form;
      if (form && typeof form.addEventListener === "function") armForm(form);
      if (form && typeof form.getAttribute === "function" && !isSameTabTarget(form.getAttribute("target"))) {
        form.setAttribute("target", "_self");
      }
    },
    true,
  );

  window.addEventListener(
    "auxclick",
    (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
      }
    },
    true,
  );

  window.addEventListener(
    "submit",
    (ev) => {
      const form = ev.target;
      if (form && typeof form.tagName === "string" && form.tagName.toUpperCase() === "FORM") {
        // Registered during capture, so it is on the form for the bubble phase of this same event,
        // after onsubmit, including when the handler calls stopPropagation.
        armForm(form);
      }
      coerceSubmissionTarget(form, ev.submitter);
    },
    true,
  );

  window.addEventListener(
    "submit",
    (ev) => {
      coerceSubmissionTarget(ev.target, ev.submitter);
    },
    false,
  );

  // Native form.submit() fires no submit event, and requestSubmit() inside a shadow root never
  // reaches the window listener, so coerce targets on both methods too. requestSubmit still
  // fires submit, so arm the form first and let the bubble listener see onsubmit mutations.
  try {
    for (const method of ["submit", "requestSubmit"]) {
      const native = HTMLFormElement.prototype[method];
      HTMLFormElement.prototype[method] = function (...args) {
        if (method === "requestSubmit") armForm(this);
        coerceSubmissionTarget(this, args[0]);
        return native.apply(this, args);
      };
    }
  } catch {}
})();`;

/**
 * Default Google Chrome user data directory for the current OS.
 */
export function defaultChromeUserDataDir(
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir(),
): string {
  if (platform === "darwin") {
    return path.join(homedir, "Library", "Application Support", "Google", "Chrome");
  }
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(homedir, "AppData", "Local");
    return path.join(localAppData, "Google", "Chrome", "User Data");
  }
  return path.join(homedir, ".config", "google-chrome");
}

/**
 * Validate that a CDP WebSocket URL targets `127.0.0.1` exclusively over `ws://`.
 * Rejects `localhost`, `0.0.0.0`, `[::1]`, `wss://`, `http://`, or any remote host.
 */
export function validateLoopbackCdpWsUrl(wsUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new Error(`Invalid Chrome CDP WebSocket URL: ${wsUrl}`);
  }
  if (parsed.protocol !== "ws:") {
    throw new Error(`real-chrome connects only over ws:// on 127.0.0.1 (got protocol '${parsed.protocol}')`);
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new Error(`real-chrome connects only to 127.0.0.1 (got host '${parsed.hostname}')`);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`real-chrome requires a valid TCP port 1-65535 on 127.0.0.1 (got '${parsed.port}')`);
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    throw new Error(
      `real-chrome requires a browser DevTools WebSocket path such as '/devtools/browser/<id>' (got '${parsed.pathname || "/"}')`,
    );
  }
  return parsed.toString();
}

/**
 * Parse Chrome's 2-line `DevToolsActivePort` file (`<port>\n<wsPath>`).
 */
export function parseDevToolsActivePort(
  raw: string,
  sourceLabel = "DevToolsActivePort",
): { port: number; wsPath: string; wsUrl: string } {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) {
    throw new Error(
      `Malformed ${sourceLabel}: expected '<port>\\n<wsPath>' (e.g. '/devtools/browser/<id>'), got ${lines.length} line(s).`,
    );
  }
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Malformed ${sourceLabel}: invalid TCP port '${lines[0]}' (expected 1-65535).`);
  }
  const wsPath = lines[1];
  if (!wsPath.startsWith("/") || wsPath === "/") {
    throw new Error(`Malformed ${sourceLabel}: invalid WebSocket path '${wsPath}'.`);
  }
  const wsUrl = validateLoopbackCdpWsUrl(`ws://127.0.0.1:${port}${wsPath}`);
  return { port, wsPath, wsUrl };
}

/**
 * Fetch `http://127.0.0.1:<port>/json/version` without following HTTP redirects (`redirect: "error"`),
 * preventing a local server from redirecting discovery off `127.0.0.1`.
 */
export async function defaultFetchJsonVersion(
  url: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    throw new Error(`real-chrome HTTP discovery connects only to http://127.0.0.1 (got '${url}')`);
  }
  const res = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(Math.min(timeoutMs, 5_000)),
  });
  const body = await res.text();
  return { status: res.status, body };
}

function enableInstructions(sessionName?: string): string {
  const name = sessionName || "<name>";
  return [
    "Chrome 136+ ignores --remote-debugging-port on the default profile. To attach to your running Chrome (144+):",
    "  1. Open chrome://inspect/#remote-debugging in Google Chrome",
    '  2. Check "Allow remote debugging for this browser instance"',
    `  3. Run 'bp session create ${name} --browser real-chrome' and click "Allow" in Chrome's "Allow remote debugging?" dialog.`,
  ].join("\n");
}

async function readDevToolsActivePortIfPresent(
  userDataDir: string,
): Promise<{ port: number; wsPath: string; wsUrl: string; filePath: string } | null> {
  const filePath = path.join(path.resolve(userDataDir), "DevToolsActivePort");
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw err;
  }
  const parsed = parseDevToolsActivePort(raw, filePath);
  return { ...parsed, filePath };
}

/**
 * Discover the loopback CDP WebSocket URL for `real-chrome`:
 * 1. Explicit `wsUrl` (validated strictly on `ws://127.0.0.1:<port>/...`)
 * 2. Explicit `port` (`--remote-debugging-port <port>`): checks explicit `userDataDir` if given,
 *    queries `http://127.0.0.1:<port>/json/version` (with `redirect: "error"`), and falls back
 *    to `<defaultUserDataDir>/DevToolsActivePort` when `/json/version` returns HTTP 404 (Chrome
 *    144+'s `chrome://inspect/#remote-debugging` server).
 * 3. `<userDataDir>/DevToolsActivePort` (defaults to standard Google Chrome user data dir).
 */
export async function discoverChromeCdpWsUrl(
  options: Pick<RealChromeLaunchOptions, "wsUrl" | "port" | "userDataDir" | "sessionName" | "startupTimeoutMs">,
  deps: Pick<RealChromeDeps, "defaultUserDataDir" | "fetchJsonVersion"> = {},
): Promise<string> {
  if (options.wsUrl !== undefined) {
    return validateLoopbackCdpWsUrl(options.wsUrl);
  }

  const fetchVersion = deps.fetchJsonVersion ?? defaultFetchJsonVersion;
  const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const defaultDir = deps.defaultUserDataDir ?? defaultChromeUserDataDir();

  if (options.port !== undefined) {
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
      throw new Error(`remoteDebuggingPort must be an integer between 1 and 65535 (got ${String(options.port)})`);
    }

    if (options.userDataDir !== undefined) {
      const explicitDir = path.resolve(options.userDataDir);
      const fromFile = await readDevToolsActivePortIfPresent(explicitDir);
      if (fromFile) {
        if (fromFile.port !== options.port) {
          throw new Error(
            `DevToolsActivePort in '${explicitDir}' reports port ${fromFile.port}, which does not match --remote-debugging-port ${options.port}.`,
          );
        }
        return fromFile.wsUrl;
      }
    }

    const versionUrl = `http://127.0.0.1:${options.port}/json/version`;
    let res: { status: number; body: string };
    try {
      res = await fetchVersion(versionUrl, timeoutMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not reach Chrome CDP endpoint at ${versionUrl}: ${msg}\n${enableInstructions(options.sessionName)}`,
      );
    }
    if (res.status === 404) {
      if (options.userDataDir === undefined) {
        const fromDefault = await readDevToolsActivePortIfPresent(defaultDir).catch(() => null);
        if (fromDefault && fromDefault.port === options.port) {
          return fromDefault.wsUrl;
        }
      }
      throw new Error(
        `Chrome at 127.0.0.1:${options.port} returned HTTP 404 for /json/version. ` +
          `Chrome's chrome://inspect/#remote-debugging server disables HTTP discovery and requires the WebSocket path from DevToolsActivePort ` +
          `(omit --remote-debugging-port to auto-discover from DevToolsActivePort, or pass --chrome-user-data-dir <dir>).`,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Chrome at ${versionUrl} returned HTTP ${res.status}.`);
    }

    let parsedJson: { webSocketDebuggerUrl?: unknown };
    try {
      parsedJson = JSON.parse(res.body) as { webSocketDebuggerUrl?: unknown };
    } catch {
      throw new Error(`Invalid JSON from ${versionUrl}`);
    }
    if (typeof parsedJson.webSocketDebuggerUrl !== "string" || !parsedJson.webSocketDebuggerUrl) {
      throw new Error(`Missing webSocketDebuggerUrl in ${versionUrl} response.`);
    }
    const validated = validateLoopbackCdpWsUrl(parsedJson.webSocketDebuggerUrl);
    const parsedUrl = new URL(validated);
    if (Number(parsedUrl.port) !== options.port) {
      throw new Error(
        `Chrome /json/version on 127.0.0.1:${options.port} advertised unexpected port '${parsedUrl.port}'.`,
      );
    }
    return validated;
  }

  const targetDir = options.userDataDir ? path.resolve(options.userDataDir) : defaultDir;
  const activePort = await readDevToolsActivePortIfPresent(targetDir);
  if (!activePort) {
    const filePath = path.join(targetDir, "DevToolsActivePort");
    throw new Error(
      `Could not attach to Google Chrome: '${filePath}' was not found.\n${enableInstructions(options.sessionName)}`,
    );
  }
  return activePort.wsUrl;
}

function formatAttachError(err: unknown, wsUrl: string, timeoutMs: number, sessionName?: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  if (/ECONNREFUSED/i.test(raw)) {
    return new Error(
      `Connection refused at ${wsUrl} (DevToolsActivePort may be stale if Chrome is closed or remote debugging was turned off).\n` +
        `${enableInstructions(sessionName)}`,
    );
  }
  if (/Timeout|timed out/i.test(raw)) {
    return new Error(
      `Timed out after ${timeoutMs}ms waiting to attach to Chrome at ${wsUrl}. ` +
        `Check Chrome for the "Allow remote debugging?" dialog and click "Allow" (or pass a larger --startup-timeout).`,
    );
  }
  if (/1006|403|socket hang up|WebSocket error|closed before/i.test(raw)) {
    return new Error(
      `Chrome closed or rejected the remote debugging connection at ${wsUrl} (${raw}). ` +
        `If Chrome showed the "Allow remote debugging?" dialog, click "Allow" rather than "Deny".`,
    );
  }
  return new Error(`Failed to attach to Chrome at ${wsUrl}: ${raw}`);
}

// ---- RFC 6455 framing helpers for the local 127.0.0.1 CDP filter proxy ----

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const firstByte = 0x80 | (opcode & 0x0f);
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([firstByte, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = firstByte;
  header[1] = 127;
  header.writeUInt32BE(0, 2);
  header.writeUInt32BE(payload.length, 6);
  return Buffer.concat([header, payload]);
}

interface ParsedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  totalBytes: number;
}

function decodeOneWsFrame(buffer: Buffer): ParsedWsFrame | null {
  if (buffer.length < 2) return null;
  const fin = (buffer[0] & 0x80) !== 0;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const high = buffer.readUInt32BE(2);
    const low = buffer.readUInt32BE(6);
    if (high !== 0) {
      throw new Error("CDP WebSocket frame exceeds 4 GiB");
    }
    length = low;
    offset = 10;
  }

  const maskBytes = masked ? 4 : 0;
  const totalBytes = offset + maskBytes + length;
  if (buffer.length < totalBytes) return null;

  let payload = buffer.subarray(offset + maskBytes, totalBytes);
  if (masked) {
    const mask = buffer.subarray(offset, offset + 4);
    const unmasked = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) {
      unmasked[i] = payload[i] ^ mask[i & 3];
    }
    payload = unmasked;
  } else {
    payload = Buffer.from(payload);
  }

  return { fin, opcode, payload, totalBytes };
}

type PendingUpstreamCall =
  | { kind: "client"; clientId: number; method: string }
  | {
      kind: "internal";
      resolve: (result: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    };

interface LocalCdpFilterProxy {
  localWsUrl: string;
  initialTargetId: string;
  ownedTargetIds: Set<string>;
  createOwnedBackgroundTarget: (markerUrl: string) => Promise<string>;
  markClosing: () => void;
  drainAndCloseAll: () => Promise<void>;
}

/**
 * Open a direct loopback WebSocket to Chrome, create bp's initial background tab, and expose a
 * one-client local `127.0.0.1` CDP filter proxy for Playwright's `chromium.connectOverCDP`.
 *
 * Protocol guarantees enforced before Playwright sees any target:
 * - Pre-existing user tabs, service workers, and browser UI targets are never forwarded to
 *   Playwright (immediately detached upstream), so Playwright never enables Runtime/Network/Focus
 *   or applies `Emulation.setEmulatedMedia` on user tabs.
 * - `Browser.setDownloadBehavior` is intercepted locally so Chrome's native user download path
 *   is never redirected into Playwright's temporary `artifactsDir`.
 * - `Browser.close`, `Browser.setWindowBounds`, `Page.bringToFront`, and `Target.activateTarget`
 *   are blocked at the wire boundary, and `Target.createTarget` always enforces `background: true`.
 * - Late child popups (`openerId` in `ownedTargetIds`) arriving even during teardown are tracked,
 *   closed immediately, and verified absent via `Target.getTargets` before upstream disconnect.
 */
async function startLocalCdpFilterProxy(
  chromeWsUrl: string,
  timeoutMs: number,
  sessionName?: string,
): Promise<LocalCdpFilterProxy> {
  const upstreamWs = new WebSocket(chromeWsUrl);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        upstreamWs.close();
      } catch {}
      reject(new Error(`Timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onOpen = () => {
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const onError = () => {
      // Wait briefly for close event code if closing right after error, else reject
    };
    const onClose = (ev: CloseEvent) => {
      clearTimeout(timer);
      cleanup();
      reject(new Error(`WebSocket closed before open (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ""})`));
    };
    const cleanup = () => {
      upstreamWs.removeEventListener("open", onOpen);
      upstreamWs.removeEventListener("error", onError);
      upstreamWs.removeEventListener("close", onClose);
    };

    upstreamWs.addEventListener("open", onOpen);
    upstreamWs.addEventListener("error", onError);
    upstreamWs.addEventListener("close", onClose);
  }).catch((err) => {
    throw formatAttachError(err, chromeWsUrl, timeoutMs, sessionName);
  });

  let upstreamSeq = 1;
  const pendingUpstream = new Map<number, PendingUpstreamCall>();
  const ownedTargetIds = new Set<string>();
  const attachedTargetIds = new Set<string>();
  const ownedSessions = new Set<string>();
  let autoAttachRequestedByClient = false;
  let clientSocket: Socket | undefined;
  let proxyClosing = false;
  let proxyClosed = false;

  const sendToClient = (obj: Record<string, unknown>) => {
    if (!clientSocket || clientSocket.destroyed || !clientSocket.writable) return;
    const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"));
    clientSocket.write(frame);
  };

  const sendUpstreamRaw = (obj: Record<string, unknown>) => {
    if (upstreamWs.readyState !== WebSocket.OPEN) {
      throw new Error("Upstream Chrome CDP WebSocket is not open");
    }
    upstreamWs.send(JSON.stringify(obj));
  };

  const sendInternal = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    callTimeoutMs = 5_000,
  ): Promise<Record<string, unknown>> => {
    if (upstreamWs.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Upstream Chrome CDP WebSocket is closed"));
    }
    const id = upstreamSeq++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingUpstream.delete(id);
        reject(new Error(`Upstream CDP ${method} timed out after ${callTimeoutMs}ms`));
      }, callTimeoutMs);
      pendingUpstream.set(id, { kind: "internal", resolve, reject, timer });
      try {
        sendUpstreamRaw({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        pendingUpstream.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const attachOwnedTargetUpstream = async (tid: string): Promise<void> => {
    if (!tid || attachedTargetIds.has(tid) || proxyClosing || proxyClosed) return;
    attachedTargetIds.add(tid);
    const res = await sendInternal("Target.attachToTarget", { targetId: tid, flatten: true }).catch((err) => {
      attachedTargetIds.delete(tid);
      throw err;
    });
    const sid = typeof res.sessionId === "string" ? res.sessionId : "";
    if (sid) {
      ownedSessions.add(sid);
    }
  };

  upstreamWs.addEventListener("message", (ev) => {
    const rawText =
      typeof ev.data === "string"
        ? ev.data
        : Buffer.isBuffer(ev.data)
        ? ev.data.toString("utf8")
        : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return;
    }

    // 1. Handle RPC replies
    if (typeof msg.id === "number") {
      const entry = pendingUpstream.get(msg.id);
      if (!entry) return;
      pendingUpstream.delete(msg.id);

      if (entry.kind === "internal") {
        clearTimeout(entry.timer);
        if (msg.error) {
          const errObj = msg.error as { message?: string };
          entry.reject(new Error(errObj?.message || JSON.stringify(msg.error)));
        } else {
          entry.resolve((msg.result as Record<string, unknown>) ?? {});
        }
        return;
      }

      if (entry.method === "Target.createTarget") {
        const tid = (msg.result as { targetId?: unknown } | undefined)?.targetId;
        if (typeof tid === "string" && tid) {
          ownedTargetIds.add(tid);
          if (autoAttachRequestedByClient) {
            void attachOwnedTargetUpstream(tid).catch(() => {});
          }
        }
      } else if (entry.method === "Target.attachToBrowserTarget") {
        const sid = (msg.result as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sid === "string" && sid) {
          ownedSessions.add(sid);
        }
      }

      sendToClient({ ...msg, id: entry.clientId });
      return;
    }

    // 2. Handle CDP events
    const method = typeof msg.method === "string" ? msg.method : "";
    const outerSessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
    const params = (msg.params as Record<string, unknown> | undefined) ?? {};

    if (method === "Browser.downloadWillBegin" || method === "Browser.downloadProgress") {
      return;
    }

    // Read-only target discovery events (from our internal Target.setDiscoverTargets):
    // adopt child popups spawned by owned tabs, and never forward discovery noise to Playwright.
    if (
      !outerSessionId &&
      (method === "Target.targetCreated" ||
        method === "Target.targetInfoChanged" ||
        method === "Target.targetDestroyed")
    ) {
      if (method === "Target.targetCreated") {
        const ti = (params.targetInfo as Record<string, unknown> | undefined) ?? {};
        const tid = typeof ti.targetId === "string" ? ti.targetId : "";
        const openerId = typeof ti.openerId === "string" ? ti.openerId : "";
        if (tid && openerId && ownedTargetIds.has(openerId)) {
          ownedTargetIds.add(tid);
          if (proxyClosing) {
            void sendInternal("Target.closeTarget", { targetId: tid }).catch(() => {});
          } else if (autoAttachRequestedByClient) {
            void attachOwnedTargetUpstream(tid).catch(() => {});
          }
        }
      } else if (method === "Target.targetDestroyed") {
        const tid = typeof params.targetId === "string" ? params.targetId : "";
        if (tid) attachedTargetIds.delete(tid);
      }
      return;
    }

    // Because root Target.setAutoAttach is NEVER sent to Chrome, every Target.attachedToTarget
    // arriving from Chrome is either one of our explicit `Target.attachToTarget` calls on an
    // owned tab or a subframe/worker auto-attached by Playwright's per-page Target.setAutoAttach!
    if (method === "Target.attachedToTarget") {
      const childSid = typeof params.sessionId === "string" ? params.sessionId : "";
      const ti = (params.targetInfo as Record<string, unknown> | undefined) ?? {};
      const tid = typeof ti.targetId === "string" ? ti.targetId : "";
      if (proxyClosing && !outerSessionId && tid && ownedTargetIds.has(tid)) {
        void sendInternal("Target.closeTarget", { targetId: tid }).catch(() => {});
        return;
      }
      if (childSid) {
        ownedSessions.add(childSid);
      }
      sendToClient(msg);
      return;
    }

    if (method === "Target.detachedFromTarget") {
      const childSid = typeof params.sessionId === "string" ? params.sessionId : "";
      if (childSid) ownedSessions.delete(childSid);
      const tid = typeof params.targetId === "string" ? params.targetId : "";
      if (tid) attachedTargetIds.delete(tid);
      sendToClient(msg);
      return;
    }

    if (outerSessionId && !ownedSessions.has(outerSessionId)) {
      return;
    }

    sendToClient(msg);
  });

  upstreamWs.addEventListener("close", () => {
    for (const [, entry] of pendingUpstream) {
      if (entry.kind === "internal") {
        clearTimeout(entry.timer);
        entry.reject(new Error("Upstream Chrome CDP WebSocket closed"));
      }
    }
    pendingUpstream.clear();
    if (clientSocket && !clientSocket.destroyed) {
      try {
        clientSocket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
      } catch {}
      clientSocket.destroy();
    }
  });

  const handleClientJson = (rawJson: string) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      return;
    }
    const clientId = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
    const params =
      msg.params && typeof msg.params === "object"
        ? { ...(msg.params as Record<string, unknown>) }
        : {};

    if (typeof clientId !== "number" || !method) return;

    const replySuccess = (result: Record<string, unknown> = {}) => {
      sendToClient({
        id: clientId,
        ...(sessionId ? { sessionId } : {}),
        result,
      });
    };

    // Never allow Playwright to redirect user profile downloads, quit Chrome, resize the user's
    // window, or activate/focus any tab.
    if (
      method === "Browser.setDownloadBehavior" ||
      method === "Browser.close" ||
      method === "Page.bringToFront" ||
      method === "Target.activateTarget"
    ) {
      replySuccess({});
      return;
    }
    if (method === "Browser.setWindowBounds") {
      sendToClient({
        id: clientId,
        ...(sessionId ? { sessionId } : {}),
        error: { code: -32000, message: "real-chrome refuses Browser.setWindowBounds" },
      });
      return;
    }

    // Intercept root-level Target.setAutoAttach so Chrome NEVER attaches a debugger session to
    // pre-existing user tabs or extension service workers in the first place! Instead, enable
    // read-only Target.setDiscoverTargets (for child-popup detection) and explicitly attach ONLY
    // `ownedTargetIds` via `Target.attachToTarget`.
    if (method === "Target.setAutoAttach" && !sessionId) {
      autoAttachRequestedByClient = Boolean(params.autoAttach);
      void (async () => {
        try {
          if (autoAttachRequestedByClient) {
            await sendInternal("Target.setDiscoverTargets", { discover: true });
            for (const tid of Array.from(ownedTargetIds)) {
              await attachOwnedTargetUpstream(tid);
            }
          }
          replySuccess({});
        } catch (err) {
          sendToClient({
            id: clientId,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          });
        }
      })();
      return;
    }

    let outParams = params;
    if (method === "Target.createTarget") {
      outParams = { ...params, background: true };
    }

    const upstreamId = upstreamSeq++;
    pendingUpstream.set(upstreamId, { kind: "client", clientId, method });
    try {
      sendUpstreamRaw({
        id: upstreamId,
        method,
        params: outParams,
        ...(sessionId ? { sessionId } : {}),
      });
    } catch (err) {
      pendingUpstream.delete(upstreamId);
      sendToClient({
        id: clientId,
        ...(sessionId ? { sessionId } : {}),
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      });
    }
  };

  const secretPath = `/devtools/browser/${randomUUID()}`;
  let clientAccepted = false;
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket: Socket, head: Buffer) => {
    if (clientAccepted || req.url !== secretPath) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const keyHeader = req.headers["sec-websocket-key"];
    const key = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;
    if (!key) {
      socket.destroy();
      return;
    }
    clientAccepted = true;
    clientSocket = socket;
    socket.setNoDelay(true);

    const accept = createHash("sha1")
      .update(`${key.trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );

    let recvBuf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragments: Buffer[] = [];

    const drainBuffer = () => {
      while (recvBuf.length > 0) {
        let frame: ParsedWsFrame | null;
        try {
          frame = decodeOneWsFrame(recvBuf);
        } catch {
          socket.destroy();
          return;
        }
        if (!frame) break;
        recvBuf = recvBuf.subarray(frame.totalBytes);

        if (frame.opcode === 0x8) {
          try {
            socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
          } catch {}
          socket.destroy();
          return;
        }
        if (frame.opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(0x0a, frame.payload));
          }
          continue;
        }
        if (frame.opcode === 0x0a) {
          continue;
        }
        if (frame.opcode === 0x1 || frame.opcode === 0x2 || frame.opcode === 0x0) {
          fragments.push(frame.payload);
          if (frame.fin) {
            const fullText = Buffer.concat(fragments).toString("utf8");
            fragments = [];
            handleClientJson(fullText);
          }
        }
      }
    };

    if (recvBuf.length > 0) {
      drainBuffer();
    }
    socket.on("data", (chunk: Buffer) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      drainBuffer();
    });
    socket.on("error", () => {});
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    // Open bp's dedicated initial background tab BEFORE Playwright connects so its targetId is
    // already registered in `ownedTargetIds` when Playwright sends `Target.setAutoAttach`.
    const initialCreated = await sendInternal(
      "Target.createTarget",
      { url: "about:blank", background: true },
      undefined,
      timeoutMs,
    );
    const initialTargetId = String(initialCreated.targetId ?? "");
    if (!initialTargetId) {
      throw new Error("Chrome Target.createTarget did not return a targetId");
    }
    ownedTargetIds.add(initialTargetId);

    const port = (server.address() as AddressInfo).port;
    const localWsUrl = `ws://127.0.0.1:${port}${secretPath}`;

    const closeProxyServer = async () => {
      if (clientSocket && !clientSocket.destroyed) {
        try {
          clientSocket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
        } catch {}
        clientSocket.destroy();
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1_000);
        server.close(() => {
          clearTimeout(t);
          resolve();
        });
      });
    };

    const drainAndCloseAll = async () => {
      if (proxyClosed) return;
      proxyClosing = true;
      await closeProxyServer();

      if (upstreamWs.readyState === WebSocket.OPEN) {
        // Repeatedly sweep Target.getTargets so any owned tab or late child popup (`openerId` in
        // `ownedTargetIds`) is closed before disconnecting the upstream WebSocket.
        for (let pass = 0; pass < 6 && upstreamWs.readyState === WebSocket.OPEN; pass++) {
          for (const tid of Array.from(ownedTargetIds)) {
            await sendInternal("Target.closeTarget", { targetId: tid }, undefined, 2_000).catch(() => {});
          }
          const targetsRes = await sendInternal("Target.getTargets", {}, undefined, 2_000).catch(() => null);
          if (!targetsRes) break;
          const infos = Array.isArray(targetsRes.targetInfos)
            ? (targetsRes.targetInfos as Array<{ targetId?: string; openerId?: string }>)
            : [];
          let remaining = 0;
          for (const info of infos) {
            const tid = typeof info.targetId === "string" ? info.targetId : "";
            const opener = typeof info.openerId === "string" ? info.openerId : "";
            if (tid && opener && ownedTargetIds.has(opener)) {
              ownedTargetIds.add(tid);
            }
            if (tid && ownedTargetIds.has(tid)) {
              remaining++;
            }
          }
          if (remaining === 0) break;
          await sleep(40);
        }
      }

      proxyClosed = true;
      try {
        upstreamWs.close();
      } catch {}
    };

    return {
      localWsUrl,
      initialTargetId,
      ownedTargetIds,
      async createOwnedBackgroundTarget(markerUrl: string): Promise<string> {
        if (proxyClosing || proxyClosed) {
          throw new Error("real-chrome session is closing");
        }
        const res = await sendInternal(
          "Target.createTarget",
          { url: markerUrl, background: true },
          undefined,
          timeoutMs,
        );
        const tid = String(res.targetId ?? "");
        if (!tid) throw new Error("Chrome Target.createTarget did not return a targetId");
        ownedTargetIds.add(tid);
        if (autoAttachRequestedByClient) {
          await attachOwnedTargetUpstream(tid);
        }
        return tid;
      },
      markClosing() {
        proxyClosing = true;
      },
      drainAndCloseAll,
    };
  } catch (err) {
    try {
      server.close();
    } catch {}
    for (const tid of Array.from(ownedTargetIds)) {
      await sendInternal("Target.closeTarget", { targetId: tid }, undefined, 2_000).catch(() => {});
    }
    try {
      upstreamWs.close();
    } catch {}
    throw err;
  }
}

/**
 * Attach to a running Google Chrome instance over CDP on `127.0.0.1` via an in-process
 * target-isolating CDP filter proxy, open a dedicated background tab (`Target.createTarget`
 * with `background: true`), and track strictly the tabs opened by this `bp` session so
 * pre-existing user tabs are never attached, modified, listed, focused, or closed.
 */
export async function connectRealChrome(
  options: RealChromeLaunchOptions = {},
  hooks: RealChromeHooks = {},
  deps: RealChromeDeps = {},
): Promise<RealChromeSession> {
  if (options.relaunch) {
    throw new Error(
      "--relaunch is not supported for real-chrome sessions (Chrome 136+ ignores --remote-debugging-port on the default profile, and bp never quits or relaunches Chrome; enable remote debugging at chrome://inspect/#remote-debugging instead)",
    );
  }

  const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const wsUrl = await discoverChromeCdpWsUrl(options, deps);
  const proxy = await startLocalCdpFilterProxy(wsUrl, timeoutMs, options.sessionName);
  const connectFn = deps.connectOverCDP ?? ((url, opts) => chromium.connectOverCDP(url, opts));

  let browser: Browser | undefined;
  const ownedPages: Page[] = [];
  const pageTargetIds = new WeakMap<Page, string>();
  const instrumentedPages = new WeakSet<Page>();
  const pendingTabCreates = new Set<Promise<Page>>();
  let activePage!: Page;
  let closing = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const setActivePage = (next: Page) => {
    activePage = next;
    hooks.onActivePageChange?.(next);
  };

  const attachOwnedPageListeners = (page: Page, targetId?: string) => {
    if (targetId) {
      pageTargetIds.set(page, targetId);
    }
    if (!ownedPages.includes(page)) {
      ownedPages.push(page);
    }
    if (instrumentedPages.has(page)) return;
    instrumentedPages.add(page);

    if (hooks.consoleMessages) {
      const consoleMessages = hooks.consoleMessages;
      page.on("console", (msg) => {
        consoleMessages.push({
          type: msg.type(),
          text: msg.text(),
          timestamp: Date.now(),
        });
        if (consoleMessages.length > 1000) {
          consoleMessages.shift();
        }
      });
    }

    if (hooks.networkRequests) {
      const networkRequests = hooks.networkRequests;
      page.on("request", (request) => {
        networkRequests.push({
          url: request.url(),
          method: request.method(),
          timestamp: Date.now(),
        });
        if (networkRequests.length > 1000) {
          networkRequests.shift();
        }
      });
      page.on("response", (response) => {
        const req = networkRequests.find((r) => r.url === response.url() && !r.status);
        if (req) {
          req.status = response.status();
        }
      });
    }

    // Even if a child popup ever bypassed the DOM guard, record it even during teardown so
    // `close()` closes it rather than dropping the reference.
    page.on("popup", (popup) => {
      if (closed) return;
      if (closing) {
        void popup.close().catch(() => {});
        return;
      }
      attachOwnedPageListeners(popup);
    });

    page.on("close", () => {
      const tid = pageTargetIds.get(page);
      if (tid && !closing) {
        proxy.ownedTargetIds.delete(tid);
      }
      const idx = ownedPages.indexOf(page);
      if (idx >= 0) ownedPages.splice(idx, 1);
      if (!closing && !closed && activePage === page && ownedPages.length > 0) {
        setActivePage(ownedPages[0]);
      }
    });
  };

  const createAdditionalBackgroundPage = async (ctx: BrowserContext): Promise<Page> => {
    if (closing || closed) {
      throw new Error("real-chrome session is closing");
    }
    const task = (async () => {
      const markerUrl = `about:blank#__bp_${randomUUID()}`;
      const seenFromEvent: Page[] = [];
      const onPage = (p: Page) => {
        seenFromEvent.push(p);
      };
      ctx.on("page", onPage);
      try {
        const targetId = await proxy.createOwnedBackgroundTarget(markerUrl);
        const deadline = Date.now() + timeoutMs;
        while (Date.now() <= deadline) {
          const candidates = [...seenFromEvent, ...ctx.pages()];
          for (const candidate of candidates) {
            if (ownedPages.includes(candidate) || candidate.isClosed()) continue;
            if (candidate.url() === markerUrl) {
              await candidate
                .evaluate(() => {
                  history.replaceState(null, "", "about:blank");
                })
                .catch(() => {});
              attachOwnedPageListeners(candidate, targetId);
              return candidate;
            }
          }
          await sleep(25);
        }
        throw new Error(`Timed out waiting for Playwright to attach to background Chrome tab (${targetId})`);
      } finally {
        ctx.off("page", onPage);
      }
    })();
    pendingTabCreates.add(task);
    try {
      return await task;
    } finally {
      pendingTabCreates.delete(task);
    }
  };

  try {
    try {
      browser = await connectFn(proxy.localWsUrl, { timeout: timeoutMs });
    } catch (err) {
      throw formatAttachError(err, wsUrl, timeoutMs, options.sessionName);
    }

    const context = browser.contexts()[0];
    if (!context) {
      throw new Error("Connected to Chrome over CDP, but no default BrowserContext was exposed.");
    }

    // Install popup & foreground-target guard for all future documents/frames on bp-owned tabs
    // (safe because the CDP proxy attaches ONLY bp-owned tabs to `context`).
    await context.addInitScript(OWNED_TAB_POPUP_GUARD_SCRIPT);

    let initialPage: Page | undefined = context.pages()[0];
    const deadline = Date.now() + timeoutMs;
    while (!initialPage && Date.now() <= deadline) {
      await sleep(25);
      initialPage = context.pages()[0];
    }
    if (!initialPage) {
      throw new Error("Timed out waiting for initial background Chrome tab to initialize.");
    }

    await initialPage.evaluate(OWNED_TAB_POPUP_GUARD_SCRIPT).catch(() => {});
    attachOwnedPageListeners(initialPage, proxy.initialTargetId);
    activePage = initialPage;

    const connectedBrowser = browser;
    const closeOwnedPage = async (page: Page) => {
      const tid = pageTargetIds.get(page);
      if (!page.isClosed()) {
        await page.close().catch(() => {});
      }
      if (tid) proxy.ownedTargetIds.delete(tid);
      const idx = ownedPages.indexOf(page);
      if (idx >= 0) ownedPages.splice(idx, 1);
    };

    return {
      kind: "real-chrome",
      wsUrl,
      browser: connectedBrowser,
      context,
      currentPage: () => activePage,
      currentUrl: () => (activePage && !activePage.isClosed() ? activePage.url() : ""),
      ownedTargetIds: () => proxy.ownedTargetIds,

      async tabs(tabOpts = {}): Promise<{ text: string; data?: RealChromeTabInfo[] }> {
        const act = tabOpts.action ?? "list";

        if (act === "list") {
          const items: RealChromeTabInfo[] = ownedPages.map((p, i) => ({
            index: i,
            targetId: pageTargetIds.get(p) ?? "",
            url: redactInventoryUrl(p.isClosed() ? "" : p.url()),
            owned: true,
            active: p === activePage,
          }));
          const lines = items.map((t) => `${t.index}: ${t.url}${t.active ? " [active]" : ""}`);
          return {
            text: `Tabs (${items.length}):\n${lines.join("\n")}`,
            data: items,
          };
        }

        if (act === "new") {
          const newPage = await createAdditionalBackgroundPage(context);
          setActivePage(newPage);
          if (tabOpts.url) {
            await newPage.goto(tabOpts.url, { waitUntil: "domcontentloaded" });
          }
          return { text: `Created new tab${tabOpts.url ? ` at ${tabOpts.url}` : ""}` };
        }

        if (act === "switch") {
          if (tabOpts.index === undefined || tabOpts.index < 0 || tabOpts.index >= ownedPages.length) {
            throw new Error(
              `Invalid tab index. Valid range: 0-${Math.max(0, ownedPages.length - 1)} (real-chrome manages only tabs opened by this bp session)`,
            );
          }
          setActivePage(ownedPages[tabOpts.index]);
          return { text: `Switched to tab ${tabOpts.index}: ${redactInventoryUrl(activePage.url())}` };
        }

        if (act === "close") {
          if (ownedPages.length <= 1) {
            throw new Error("Cannot close the last bp-owned tab (use session_destroy to close the session)");
          }
          const closeIndex = tabOpts.index ?? ownedPages.indexOf(activePage);
          if (closeIndex < 0 || closeIndex >= ownedPages.length) {
            throw new Error(
              `Invalid tab index. Valid range: 0-${ownedPages.length - 1} (real-chrome closes only tabs opened by this bp session)`,
            );
          }
          const targetPage = ownedPages[closeIndex];
          const wasActive = targetPage === activePage;
          await closeOwnedPage(targetPage);
          if (wasActive && ownedPages.length > 0) {
            setActivePage(ownedPages[0]);
          }
          return { text: `Closed tab ${closeIndex}` };
        }

        throw new Error(`Unknown action: ${String(act)}`);
      },

      async close(): Promise<void> {
        if (closePromise) return closePromise;
        closing = true;
        proxy.markClosing();
        closePromise = (async () => {
          if (closed) return;
          if (pendingTabCreates.size > 0) {
            await Promise.allSettled(Array.from(pendingTabCreates));
          }
          while (ownedPages.length > 0) {
            const p = ownedPages.shift()!;
            if (!p.isClosed()) {
              await p.close().catch(() => {});
            }
          }
          await connectedBrowser.close().catch(() => {});
          await proxy.drainAndCloseAll();
          closed = true;
        })();
        return closePromise;
      },
    };
  } catch (err) {
    await browser?.close().catch(() => {});
    await proxy.drainAndCloseAll().catch(() => {});
    throw err;
  }
}
