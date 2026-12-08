import { chromium, firefox, webkit, _electron, type Browser, type BrowserContext, type Page, type ElectronApplication } from 'playwright';
import type { BrowserSession, BrowserType, SessionInfo, ConsoleMessage, NetworkRequest, DownloadRecord, ChromiumLaunchOptions, ElectronLaunchOptions, TauriLaunchOptions, RealFirefoxLaunchOptions, RealChromeLaunchOptions, RealSafariLaunchOptions, RemoteEdgeLaunchOptions, RemoteChromeLaunchOptions, RemoteFirefoxLaunchOptions } from './types.js';
import { launchTauri, type TauriSession } from './tauri.js';
import { connectRealFirefox, RealFirefoxRestoreError, type RealFirefoxSession } from './real-firefox.js';
import { connectRealChrome, type RealChromeSession } from './real-chrome.js';
import { connectRemoteEdge, type RemoteEdgeSession } from './remote-edge.js';
import { connectRemoteChrome, type RemoteChromeSession } from './remote-chrome.js';
import { connectRemoteFirefox, type RemoteFirefoxSession } from './remote-firefox.js';
import { connectRealSafari, protectedRealSafariPids, type RealSafariSession } from './real-safari.js';
import { connectFirefoxExt, type FirefoxExtSession } from './firefox-ext.js';
import { redactInventoryUrl } from './url.js';

type LaunchOptions = ChromiumLaunchOptions | ElectronLaunchOptions | TauriLaunchOptions | RealFirefoxLaunchOptions | RealChromeLaunchOptions | RealSafariLaunchOptions | RemoteEdgeLaunchOptions | RemoteChromeLaunchOptions | RemoteFirefoxLaunchOptions;

class SessionManager {
  private sessions: Map<string, BrowserSession> = new Map();

  async create(name: string, type: BrowserType = 'chromium', headless: boolean = true, launch?: LaunchOptions): Promise<BrowserSession> {
    return this.createWithStorage(name, type, headless, undefined, launch);
  }

  async createWithStorage(name: string, type: BrowserType = 'chromium', headless: boolean = true, storageState?: object, launch?: LaunchOptions): Promise<BrowserSession> {
    if (this.sessions.has(name)) {
      throw new Error(`Session '${name}' already exists`);
    }

    if ((type === 'real-firefox' || type === 'real-chrome' || type === 'real-safari' || type === 'firefox-ext' || type === 'remote-edge' || type === 'remote-chrome' || type === 'remote-firefox') && storageState !== undefined) {
      throw new Error(
        `storage_load is not supported for ${type} sessions (${type} never imports or stores cookies, storage state, or credentials)`,
      );
    }

    if (type === 'real-safari') {
      const existing = [...this.sessions.values()].find((session) => session.type === 'real-safari');
      if (existing || protectedRealSafariPids.size > 0) {
        const which = existing
          ? `session '${existing.name}' is still open`
          : 'a safaridriver this process spawned is still running';
        throw new Error(
          `real-safari ${which}. Safari hosts one WebDriver session at a time, so bp will not start or attach another safaridriver.`,
        );
      }
    }

    let browser: Browser | BrowserContext | ElectronApplication | TauriSession | RealFirefoxSession | RealChromeSession | RealSafariSession | FirefoxExtSession;
    let context: BrowserContext;
    let page: Page;
    let tauri: TauriSession | undefined;
    let realFirefox: RealFirefoxSession | FirefoxExtSession | undefined;
    let realChrome: RealChromeSession | undefined;
    let remoteEdge: RemoteEdgeSession | undefined;
    let remoteFirefox: RemoteFirefoxSession | undefined;
    let remoteChrome: RemoteChromeSession | undefined;
    let realSafari: RealSafariSession | undefined;
    let sessionRef: BrowserSession | undefined;

    const consoleMessages: ConsoleMessage[] = [];
    const networkRequests: NetworkRequest[] = [];
    const downloads: DownloadRecord[] = [];
    let nextDownloadId = 1;

    // Context options with optional storage state
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const contextOptions = { acceptDownloads: true, ...(storageState ? { storageState: storageState as any } : {}) };

    if (type === 'firefox-ext') {
      realFirefox = await connectFirefoxExt();
      browser = realFirefox;
      context = undefined as unknown as BrowserContext;
      page = undefined as unknown as Page;
    } else if (type === 'real-chrome') {
      const chromeLaunch = (launch as RealChromeLaunchOptions | undefined) ?? {};
      realChrome = await connectRealChrome(
        { ...chromeLaunch, sessionName: name },
        {
          consoleMessages,
          networkRequests,
          onActivePageChange: (nextPage) => {
            if (sessionRef) {
              sessionRef.page = nextPage;
              sessionRef.refMap = {};
            }
          },
        },
      );
      browser = realChrome.browser;
      context = realChrome.context;
      page = realChrome.currentPage();
    } else if (type === 'remote-edge') {
      const edgeLaunch = (launch as RemoteEdgeLaunchOptions | undefined) ?? {
        sshPath: '',
        host: '',
        remotePort: 0,
        localPort: 0,
      };
      const edge = await connectRemoteEdge(
        { ...edgeLaunch, sessionName: name },
        {
          consoleMessages,
          networkRequests,
          onActivePageChange: (nextPage) => {
            if (sessionRef) {
              sessionRef.page = nextPage;
              sessionRef.refMap = {};
            }
          },
        },
      );
      remoteEdge = edge;
      realChrome = edge.chrome;
      browser = edge.chrome.browser;
      context = edge.chrome.context;
      page = edge.chrome.currentPage();
    } else if (type === 'remote-chrome') {
      const chromeLaunch = (launch as RemoteChromeLaunchOptions | undefined) ?? {
        sshPath: '',
        host: '',
        remotePort: 0,
        localPort: 0,
      };
      const remote = await connectRemoteChrome(
        { ...chromeLaunch, sessionName: name },
        {
          consoleMessages,
          networkRequests,
          onActivePageChange: (nextPage) => {
            if (sessionRef) {
              sessionRef.page = nextPage;
              sessionRef.refMap = {};
            }
          },
        },
      );
      remoteChrome = remote;
      realChrome = remote.chrome;
      browser = remote.chrome.browser;
      context = remote.chrome.context;
      page = remote.chrome.currentPage();
    } else if (type === 'real-safari') {
      const safariLaunch = (launch as RealSafariLaunchOptions | undefined) ?? {};
      realSafari = await connectRealSafari({ ...safariLaunch, sessionName: name });
      browser = realSafari;
      context = undefined as unknown as BrowserContext;
      page = undefined as unknown as Page;
    } else if (type === 'remote-firefox') {
      const firefoxLaunch = (launch as RemoteFirefoxLaunchOptions | undefined) ?? {
        sshPath: '',
        host: '',
        remotePort: 0,
        localPort: 0,
      };
      const remote = await connectRemoteFirefox(
        { ...firefoxLaunch, sessionName: name },
        { consoleMessages, networkRequests },
      );
      remoteFirefox = remote;
      realFirefox = remote.firefox;
      browser = remote.firefox;
      context = undefined as unknown as BrowserContext;
      page = undefined as unknown as Page;
    } else if (type === 'real-firefox') {
      const ffLaunch = (launch as RealFirefoxLaunchOptions | undefined) ?? {};
      realFirefox = await connectRealFirefox({ ...ffLaunch, sessionName: name }, { consoleMessages, networkRequests });
      browser = realFirefox;
      context = undefined as unknown as BrowserContext;
      page = undefined as unknown as Page;
    } else if (type === 'tauri') {
      tauri = await launchTauri(launch as TauriLaunchOptions | undefined);
      browser = tauri;
      context = undefined as unknown as BrowserContext;
      page = undefined as unknown as Page;
    } else if (type === 'electron') {
      const electronLaunch = launch as ElectronLaunchOptions | undefined;
      // Drive an Electron app. The window from firstWindow() is a normal Playwright Page,
      // so every page-centric action works unchanged. headless and storageState do not
      // apply to an Electron launch and are ignored.
      const app = await _electron.launch({
        args: electronLaunch?.args ?? ['.'],
        executablePath: electronLaunch?.executablePath,
        cwd: electronLaunch?.cwd,
        env: electronLaunch?.env ? { ...process.env, ...electronLaunch.env } as Record<string, string> : undefined,
      });
      try {
        // If firstWindow()/context() throws, the app is launched but never stored in the
        // session map — close it here so the Electron process isn't orphaned.
        page = await app.firstWindow();
        context = app.context();
        browser = app;
      } catch (e) {
        await app.close().catch(() => {});
        throw e;
      }
    } else if (type === 'chromium') {
      const chromiumLaunch = launch as ChromiumLaunchOptions | undefined;
      browser = await chromium.launch({ headless, args: chromiumLaunch?.args });
      context = await browser.newContext(contextOptions);
      page = await context.newPage();
    } else if (type === 'firefox') {
      browser = await firefox.launch({ headless });
      context = await browser.newContext(contextOptions);
      page = await context.newPage();
    } else if (type === 'webkit') {
      browser = await webkit.launch({ headless });
      context = await browser.newContext(contextOptions);
      page = await context.newPage();
    } else if (type === 'camoufox') {
      // camoufox-js is an OPTIONAL dependency (stealth engine) — loaded lazily; install it to use this type.
      let Camoufox: (opts: { headless: boolean }) => Promise<Browser>;
      try {
        ({ Camoufox } = (await import('camoufox-js')) as { Camoufox: typeof Camoufox });
      } catch {
        throw new Error("The 'camoufox' browser type requires the optional 'camoufox-js' package. Install it with: npm install camoufox-js");
      }
      browser = await Camoufox({ headless }) as Browser;
      context = await browser.newContext(contextOptions);
      page = await context.newPage();
    } else {
      throw new Error(`Unknown browser type: ${type}`);
    }

    if (type !== 'tauri' && type !== 'real-firefox' && type !== 'real-chrome' && type !== 'remote-edge' && type !== 'remote-chrome' && type !== 'remote-firefox' && type !== 'real-safari' && type !== 'firefox-ext') {
      // Set up console message listener
      page.on('console', (msg) => {
        consoleMessages.push({
          type: msg.type(),
          text: msg.text(),
          timestamp: Date.now(),
        });
        // Keep only last 1000 messages
        if (consoleMessages.length > 1000) {
          consoleMessages.shift();
        }
      });

      // Set up network request listener
      page.on('request', (request) => {
        networkRequests.push({
          url: request.url(),
          method: request.method(),
          timestamp: Date.now(),
        });
        // Keep only last 1000 requests
        if (networkRequests.length > 1000) {
          networkRequests.shift();
        }
      });

      page.on('response', (response) => {
        const req = networkRequests.find(r => r.url === response.url() && !r.status);
        if (req) {
          req.status = response.status();
        }
      });

      page.on('download', (download) => {
        downloads.push({
          id: `d${nextDownloadId++}`,
          suggestedFilename: download.suggestedFilename(),
          url: download.url(),
          createdAt: new Date().toISOString(),
          download,
        });
        if (downloads.length > 100) {
          downloads.shift();
        }
      });
    }

    const session: BrowserSession = {
      name,
      type,
      browser,
      context,
      page,
      createdAt: new Date(),
      lastUsedAt: new Date(),
      consoleMessages,
      networkRequests,
      downloads,
      refMap: {},
      tauri,
      realFirefox,
      realChrome,
      remoteEdge,
      remoteChrome,
      remoteFirefox,
      realSafari,
    };
    sessionRef = session;

    this.sessions.set(name, session);
    return session;
  }

  get(name: string): BrowserSession | undefined {
    return this.sessions.get(name);
  }

  /** Record use of a session (no-op when it does not exist). */
  touch(name: string): void {
    const session = this.sessions.get(name);
    if (session) session.lastUsedAt = new Date();
  }

  getOrThrow(name: string): BrowserSession {
    const session = this.sessions.get(name);
    if (!session) {
      throw new Error(`Session '${name}' not found. Create it first with session_create.`);
    }
    // Every action on a session resolves it here, so this stamps use for MCP callers too.
    session.lastUsedAt = new Date();
    return session;
  }

  async destroy(name: string): Promise<void> {
    const session = this.sessions.get(name);
    if (!session) {
      throw new Error(`Session '${name}' not found`);
    }

    this.sessions.delete(name);
    try {
      if (session.type === 'remote-edge' && session.remoteEdge) {
        await session.remoteEdge.close();
      } else if (session.type === 'remote-chrome' && session.remoteChrome) {
        await session.remoteChrome.close();
      } else if (session.type === 'remote-firefox' && session.remoteFirefox) {
        await session.remoteFirefox.close();
      } else if (session.type === 'real-chrome' && session.realChrome) {
        await session.realChrome.close();
      } else if (session.type === 'real-safari' && session.realSafari) {
        await session.realSafari.close();
      } else if ((session.type === 'real-firefox' || session.type === 'firefox-ext') && session.realFirefox) {
        await session.realFirefox.close();
      } else if (session.type === 'tauri' && session.tauri) {
        await session.tauri.close();
      } else if (session.type === 'electron') {
        // Closing the ElectronApplication tears down its context+window; calling
        // context.close() on an Electron context is redundant/erroneous, so skip it.
        await (session.browser as ElectronApplication).close();
      } else {
        await session.context.close();
        if ('close' in session.browser) {
          await (session.browser as Browser).close();
        }
      }
    } catch (e) {
      // The session is gone either way. A Firefox left in robot mode is reported, never swallowed.
      // Remote Firefox cleanup uncertainty is also a failure, not a successful destroy.
      if (session.type === "remote-firefox") throw e;
      if (e instanceof RealFirefoxRestoreError) throw e;
      // Browser may already be closed
    }
  }

  list(now: number = Date.now()): SessionInfo[] {
    const result: SessionInfo[] = [];
    for (const session of this.sessions.values()) {
      result.push({
        name: session.name,
        type: session.type,
        url: redactInventoryUrl(
          session.type === 'tauri'
            ? String(session.tauri?.hello.href ?? "")
            : session.type === 'real-firefox' || session.type === 'firefox-ext' || session.type === 'remote-firefox'
            ? String(session.realFirefox?.currentUrl() ?? "")
            : session.type === 'real-chrome' || session.type === 'remote-edge' || session.type === 'remote-chrome'
            ? String(session.realChrome?.currentUrl() ?? "")
            : session.type === 'real-safari'
            ? String(session.realSafari?.currentUrl() ?? "")
            : session.page.url(),
        ),
        createdAt: session.createdAt.toISOString(),
        lastUsedAt: session.lastUsedAt.toISOString(),
        idleMs: Math.max(0, now - session.lastUsedAt.getTime()),
      });
    }
    return result;
  }

  async destroyAll(): Promise<void> {
    const names = Array.from(this.sessions.keys());
    for (const name of names) {
      try {
        await this.destroy(name);
      } catch (e) {
        if (e instanceof Error) console.error(`[sessions] ${e.message}`);
      }
    }
  }
}

export const sessionManager = new SessionManager();
