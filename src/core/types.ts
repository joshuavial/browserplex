import type { Browser, BrowserContext, Page, ElectronApplication, Download } from 'playwright';
import type { TauriLaunchOptions, TauriSession } from './tauri.js';
import type { RealFirefoxLaunchOptions, RealFirefoxSession } from './real-firefox.js';
import type { RealChromeLaunchOptions, RealChromeSession } from './real-chrome.js';
import type { RemoteEdgeLaunchOptions, RemoteEdgeSession } from './remote-edge.js';
import type { RemoteChromeLaunchOptions, RemoteChromeSession } from './remote-chrome.js';
import type { RemoteFirefoxLaunchOptions, RemoteFirefoxSession } from './remote-firefox.js';
import type { RealSafariLaunchOptions, RealSafariSession } from './real-safari.js';
import type { FirefoxExtSession } from './firefox-ext.js';

export type BrowserType = 'chromium' | 'firefox' | 'webkit' | 'camoufox' | 'electron' | 'tauri' | 'real-firefox' | 'real-chrome' | 'real-safari' | 'firefox-ext' | 'remote-edge' | 'remote-chrome' | 'remote-firefox';

export const BROWSER_TYPES: readonly BrowserType[] = ['chromium', 'firefox', 'webkit', 'camoufox', 'electron', 'tauri', 'real-firefox', 'real-chrome', 'real-safari', 'firefox-ext', 'remote-edge', 'remote-chrome', 'remote-firefox'];

/** Browser used when none is given: $BROWSERPLEX_BROWSER, else camoufox (passes bot walls chromium stalls on). */
export function defaultBrowserType(): BrowserType {
  const env = process.env.BROWSERPLEX_BROWSER;
  if (!env) return 'camoufox';
  if (!(BROWSER_TYPES as readonly string[]).includes(env)) {
    throw new Error(`BROWSERPLEX_BROWSER must be one of ${BROWSER_TYPES.join('|')} (got '${env}')`);
  }
  return env as BrowserType;
}

/** Launch options used only when type === 'chromium'. */
export interface ChromiumLaunchOptions {
  /** Raw Chromium process arguments, e.g. fake-media flags for deterministic tests. */
  args?: string[];
}

/** Launch options used only when type === 'electron'. */
export interface ElectronLaunchOptions {
  /** Args passed to electron (default ['.']). Typically the path to the target app. */
  args?: string[];
  /**
   * Path to the Electron binary to launch. This is what selects WHICH Electron is used
   * (e.g. the target app's own `node_modules/.bin/electron`). When omitted, Playwright
   * falls back to `require('electron')` resolved from browserplex's install — which is a
   * dev-only devDependency, so production users driving their own app should set this.
   */
  executablePath?: string;
  /** Spawn working directory (NOT used to resolve the Electron binary — that's executablePath). */
  cwd?: string;
  /** Extra environment for the launched app (e.g. test-mode hooks). */
  env?: Record<string, string>;
}

export type { TauriLaunchOptions, RealFirefoxLaunchOptions, RealChromeLaunchOptions, RealSafariLaunchOptions, RemoteEdgeLaunchOptions, RemoteChromeLaunchOptions, RemoteFirefoxLaunchOptions };

export interface ConsoleMessage {
  type: string;
  text: string;
  timestamp: number;
}

export interface NetworkRequest {
  url: string;
  method: string;
  status?: number;
  timestamp: number;
}

export interface DownloadRecord {
  id: string;
  suggestedFilename: string;
  url: string;
  createdAt: string;
  savedPath?: string;
  download: Download;
}

/**
 * Ref map for element references from ARIA snapshots.
 * Derived from agent-browser by Vercel Inc. (Apache 2.0)
 */
export interface RefMap {
  [ref: string]: {
    role: string;
    name?: string;
    /** Index for disambiguation when multiple elements have same role+name */
    nth?: number;
    /** Optional snapshot traversal options preserved so ref lookup uses the identical traversal */
    scopeSelector?: string;
    interactive?: boolean;
    compact?: boolean;
    maxDepth?: number;
    context?: string;
  };
}

export interface BrowserSession {
  name: string;
  type: BrowserType;
  browser: Browser | BrowserContext | ElectronApplication | TauriSession | RealFirefoxSession | RealChromeSession | RealSafariSession | FirefoxExtSession;
  context: BrowserContext;
  page: Page;
  tauri?: TauriSession;
  /** Set for real-firefox (WebDriver BiDi) and firefox-ext (bp WebExtension) sessions. */
  realFirefox?: RealFirefoxSession | FirefoxExtSession;
  realChrome?: RealChromeSession;
  /** Set for remote-edge. Owns the SSH forward and the CDP session it attached. */
  remoteEdge?: RemoteEdgeSession;
  /** Set for remote-chrome. Owns the SSH forward and the CDP session it attached. Not local Chrome. */
  remoteChrome?: RemoteChromeSession;
  /** Set for remote-firefox. Owns the SSH forward and the attached BiDi session. Not a local Firefox process. */
  remoteFirefox?: RemoteFirefoxSession;
  /** Set for real-safari (safaridriver WebDriver) sessions. */
  realSafari?: RealSafariSession;
  createdAt: Date;
  /** Last time a command targeted this session (stamped on create and on every daemon request). */
  lastUsedAt: Date;
  consoleMessages: ConsoleMessage[];
  networkRequests: NetworkRequest[];
  downloads: DownloadRecord[];
  /** Cached refs from last snapshot */
  refMap: RefMap;
}

export interface SessionInfo {
  name: string;
  type: BrowserType;
  url: string;
  createdAt: string;
  lastUsedAt: string;
  /** Milliseconds since lastUsedAt at the time of listing. */
  idleMs: number;
}

export interface StoredSession {
  domain: string;
  name: string;
  path: string;
  modifiedAt: string;
}

export interface LockInfo {
  domain: string;
  acquiredAt: number;
  pid: number;
}

/**
 * Result of a core action. Frontends (MCP server, CLI/daemon) map this to their
 * own output: the MCP adapter turns `text`/`image` into content blocks; the CLI
 * prints `text` (or `data` under --json). Actions throw `Error` on failure.
 *
 * `data` MUST be JSON-serializable (plain objects/arrays/primitives) — it is the
 * daemon/CLI wire payload in later beads.
 */
export interface ActionResult {
  /** Human-readable summary (identical to the MCP server's prior success() text). */
  text: string;
  /** Structured payload for scripting (list/console/network/evaluate). JSON-serializable. */
  data?: unknown;
  /** Base64 image payload (screenshot only). */
  image?: { base64: string; mimeType: string };
}
