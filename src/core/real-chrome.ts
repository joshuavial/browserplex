import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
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
  /** Override Playwright's `chromium.connectOverCDP` (for tests). */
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

async function defaultFetchJsonVersion(
  url: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(Math.min(timeoutMs, 5_000)) });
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
 * 2. Explicit `port` (`--remote-debugging-port <port>`): uses `<userDataDir>/DevToolsActivePort`
 *    when present and matching `port` (required for `chrome://inspect/#remote-debugging` where
 *    HTTP `/json/version` returns 404), otherwise queries `http://127.0.0.1:<port>/json/version`.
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
      // Chrome 144+'s chrome://inspect/#remote-debugging server returns 404 on /json/version
      // and accepts connections only on the exact WebSocket path in DevToolsActivePort.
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

/**
 * Attach to a running Google Chrome instance over CDP on `127.0.0.1`, open a dedicated
 * background tab (`Target.createTarget` with `background: true`), and track strictly the
 * tabs opened by this `bp` session so pre-existing user tabs are never listed, focused,
 * modified, or closed.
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
  const connectFn = deps.connectOverCDP ?? ((url, opts) => chromium.connectOverCDP(url, opts));

  let browser: Browser;
  try {
    browser = await connectFn(wsUrl, { timeout: timeoutMs });
  } catch (err) {
    throw formatAttachError(err, wsUrl, timeoutMs, options.sessionName);
  }

  let browserCdp: CDPSession | undefined;
  const ownedPages: Page[] = [];
  const ownedTargets = new Set<string>();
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
      ownedTargets.add(targetId);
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

    // Track any popup spawned by a bp-owned tab so session destroy cleans it up too.
    page.on("popup", (popup) => {
      if (closing || closed) return;
      attachOwnedPageListeners(popup);
    });

    page.on("close", () => {
      const tid = pageTargetIds.get(page);
      if (tid) ownedTargets.delete(tid);
      const idx = ownedPages.indexOf(page);
      if (idx >= 0) ownedPages.splice(idx, 1);
      if (!closing && !closed && activePage === page && ownedPages.length > 0) {
        setActivePage(ownedPages[0]);
      }
    });
  };

  const createOwnedBackgroundPage = async (ctx: BrowserContext, cdp: CDPSession): Promise<Page> => {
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
        // Create strictly with background: true so Chrome never activates the tab or raises the window.
        // Match the attached Playwright Page by unique about:blank#__bp_<uuid> marker rather than
        // calling context.newCDPSession(page).detach() (which emits Target.detachedFromTarget by
        // targetId and causes Playwright's CRBrowser._onDetachedFromTarget to mark pages closed).
        const { targetId } = (await cdp.send("Target.createTarget", {
          url: markerUrl,
          background: true,
        })) as { targetId: string };
        ownedTargets.add(targetId);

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
    const context = browser.contexts()[0];
    if (!context) {
      throw new Error("Connected to Chrome over CDP, but no default BrowserContext was exposed.");
    }
    browserCdp = await browser.newBrowserCDPSession();
    const initialPage = await createOwnedBackgroundPage(context, browserCdp);
    activePage = initialPage;

    const closeOwnedPage = async (page: Page) => {
      const tid = pageTargetIds.get(page);
      // page.close() sends Target.closeTarget on Playwright's root session AND waits for Chrome's
      // Target.detachedFromTarget confirmation before resolving. Fall back to browserCdp if needed.
      if (!page.isClosed()) {
        await page.close().catch(async () => {
          if (tid && browserCdp) {
            await browserCdp.send("Target.closeTarget", { targetId: tid }).catch(() => {});
          }
        });
      } else if (tid && browserCdp) {
        await browserCdp.send("Target.closeTarget", { targetId: tid }).catch(() => {});
      }
      if (tid) ownedTargets.delete(tid);
      const idx = ownedPages.indexOf(page);
      if (idx >= 0) ownedPages.splice(idx, 1);
    };

    return {
      kind: "real-chrome",
      wsUrl,
      browser,
      context,
      currentPage: () => activePage,
      currentUrl: () => (activePage && !activePage.isClosed() ? activePage.url() : ""),
      ownedTargetIds: () => ownedTargets,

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
          if (!browserCdp) throw new Error("real-chrome CDP session is closed");
          const newPage = await createOwnedBackgroundPage(context, browserCdp);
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
          // Switch bp's target Page WITHOUT calling page.bringToFront() so focus is never stolen.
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
        closePromise = (async () => {
          if (closed) return;
          if (pendingTabCreates.size > 0) {
            await Promise.allSettled(Array.from(pendingTabCreates));
          }
          const pagesSnapshot = [...ownedPages];
          const extraTargets = new Set(ownedTargets);
          ownedPages.length = 0;
          ownedTargets.clear();

          for (const p of pagesSnapshot) {
            const tid = pageTargetIds.get(p);
            if (tid) extraTargets.delete(tid);
            if (!p.isClosed()) {
              await p.close().catch(async () => {
                if (tid && browserCdp) {
                  await browserCdp.send("Target.closeTarget", { targetId: tid }).catch(() => {});
                }
              });
            } else if (tid && browserCdp) {
              await browserCdp.send("Target.closeTarget", { targetId: tid }).catch(() => {});
            }
          }
          // Close any target whose Target.createTarget succeeded before its Page finished attaching.
          if (browserCdp) {
            for (const tid of extraTargets) {
              await browserCdp.send("Target.closeTarget", { targetId: tid }).catch(() => {});
            }
            await browserCdp.detach().catch(() => {});
          }
          closed = true;
          // On a connectOverCDP Browser, browser.close() closes ONLY the WebSocket transport
          // and never sends Browser.close or closes Chrome's default context / user tabs.
          await browser.close().catch(() => {});
        })();
        return closePromise;
      },
    };
  } catch (err) {
    // Clean up any tab we already opened before failing setup, then disconnect cleanly.
    if (browserCdp) {
      for (const tid of ownedTargets) {
        await browserCdp.send("Target.closeTarget", { targetId: tid }).catch(() => {});
      }
      await browserCdp.detach().catch(() => {});
    }
    await browser.close().catch(() => {});
    throw err;
  }
}
