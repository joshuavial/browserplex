import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright";
import {
  connectRealChrome,
  defaultChromeUserDataDir,
  discoverChromeCdpWsUrl,
  parseDevToolsActivePort,
  validateLoopbackCdpWsUrl,
} from "../core/real-chrome.js";
import { sessionManager } from "../core/sessions.js";
import * as actions from "../core/actions.js";

/**
 * In-memory fake CDP Browser + BrowserContext + Pages so unit tests exercise
 * `connectRealChrome`, `SessionManager`, and `actions.*` without launching Chrome.
 */
function createFakeCdpBrowser(initialUserUrls: string[] = ["https://x.com/home?secret=1"]) {
  let targetSeq = 1;
  let browserClosed = false;
  let contextClosed = false;
  let browserCdpDetached = false;
  const createTargetCalls: Array<Record<string, unknown>> = [];
  const closeTargetCalls: string[] = [];

  class FakePage extends EventEmitter {
    urlValue: string;
    targetId: string;
    closed = false;
    bringToFrontCalled = false;
    setViewportSizeCalled = false;
    private scrollPos = { scrollX: 0, scrollY: 0 };

    constructor(targetId: string, initialUrl: string) {
      super();
      this.targetId = targetId;
      this.urlValue = initialUrl;
    }

    url() {
      return this.urlValue;
    }

    isClosed() {
      return this.closed;
    }

    async goto(url: string) {
      this.urlValue = url;
      return null;
    }

    async goBack() {
      this.urlValue = "http://127.0.0.1:8080/previous";
      return null;
    }

    async title() {
      return "Fake Chrome Tab";
    }

    async bringToFront() {
      this.bringToFrontCalled = true;
    }

    async setViewportSize() {
      this.setViewportSizeCalled = true;
    }

    mouse = {
      wheel: async (dx: number, dy: number) => {
        this.scrollPos = { scrollX: this.scrollPos.scrollX + dx, scrollY: this.scrollPos.scrollY + dy };
      },
    };

    keyboard = {
      press: async () => {},
    };

    async evaluate(fnOrScript: unknown) {
      if (typeof fnOrScript === "function") {
        if (String(fnOrScript).includes("replaceState")) {
          this.urlValue = "about:blank";
          return undefined;
        }
        return this.scrollPos;
      }
      if (fnOrScript === "document.title") return "Fake Chrome Tab";
      return { ok: true, url: this.urlValue };
    }

    async close() {
      if (this.closed) return;
      this.closed = true;
      const idx = pages.indexOf(this);
      if (idx >= 0) pages.splice(idx, 1);
      this.emit("close");
    }

    emitConsole(type: string, text: string) {
      this.emit("console", { type: () => type, text: () => text });
    }

    emitNetwork(method: string, url: string, status = 200) {
      this.emit("request", { url: () => url, method: () => method });
      this.emit("response", { url: () => url, status: () => status });
    }
  }

  const pages: FakePage[] = initialUserUrls.map(
    (u, idx) => new FakePage(`user-target-${idx + 1}`, u),
  );
  const ctxEmitter = new EventEmitter();

  const context = Object.assign(ctxEmitter, {
    pages: () => [...pages] as unknown as Page[],
    newPage: async () => {
      throw new Error("context.newPage() must never be called on real-chrome (would steal tab focus)");
    },
    newCDPSession: async (page: Page) => {
      const fp = page as unknown as FakePage;
      return {
        send: async (method: string) => {
          if (method === "Target.getTargetInfo") {
            return { targetInfo: { targetId: fp.targetId, type: "page", url: fp.urlValue } };
          }
          throw new Error(`Unexpected page CDP method: ${method}`);
        },
        detach: async () => {},
      } as unknown as CDPSession;
    },
    close: async () => {
      contextClosed = true;
    },
  }) as unknown as BrowserContext;

  const browserCdp = {
    send: async (method: string, params?: Record<string, unknown>) => {
      if (method === "Target.createTarget") {
        createTargetCalls.push(params ?? {});
        const tid = `bp-target-${targetSeq++}`;
        const fp = new FakePage(tid, String(params?.url ?? "about:blank"));
        pages.push(fp);
        ctxEmitter.emit("page", fp);
        return { targetId: tid };
      }
      if (method === "Target.closeTarget") {
        const tid = String(params?.targetId ?? "");
        closeTargetCalls.push(tid);
        const found = pages.find((p) => p.targetId === tid);
        if (found) await found.close();
        return { success: true };
      }
      throw new Error(`Unexpected browser CDP method: ${method}`);
    },
    detach: async () => {
      browserCdpDetached = true;
    },
  } as unknown as CDPSession;

  const browser = {
    contexts: () => [context],
    newBrowserCDPSession: async () => browserCdp,
    close: async () => {
      browserClosed = true;
    },
  } as unknown as Browser;

  return {
    browser,
    context,
    pages,
    createTargetCalls,
    closeTargetCalls,
    isBrowserClosed: () => browserClosed,
    isContextClosed: () => contextClosed,
    isBrowserCdpDetached: () => browserCdpDetached,
    spawnPopupFrom(ownerPage: FakePage, url: string) {
      const popup = new FakePage(`popup-target-${targetSeq++}`, url);
      pages.push(popup);
      ownerPage.emit("popup", popup);
      return popup;
    },
  };
}

describe("real-chrome unit tests", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await sessionManager.destroyAll();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempDir(prefix = "bp-real-chrome-unit-"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe("defaultChromeUserDataDir", () => {
    it("resolves platform-standard Google Chrome user data directories", () => {
      expect(defaultChromeUserDataDir("darwin", "/Users/alice")).toBe(
        "/Users/alice/Library/Application Support/Google/Chrome",
      );
      expect(defaultChromeUserDataDir("linux", "/home/alice")).toBe("/home/alice/.config/google-chrome");
    });
  });

  describe("validateLoopbackCdpWsUrl & parseDevToolsActivePort", () => {
    it("accepts ws://127.0.0.1:<port>/devtools/browser/<id> and rejects non-loopback or invalid URLs", () => {
      expect(validateLoopbackCdpWsUrl("ws://127.0.0.1:9222/devtools/browser/abc-123")).toBe(
        "ws://127.0.0.1:9222/devtools/browser/abc-123",
      );

      expect(() => validateLoopbackCdpWsUrl("ws://localhost:9222/devtools/browser/abc")).toThrow(/127\.0\.0\.1/);
      expect(() => validateLoopbackCdpWsUrl("ws://0.0.0.0:9222/devtools/browser/abc")).toThrow(/127\.0\.0\.1/);
      expect(() => validateLoopbackCdpWsUrl("ws://[::1]:9222/devtools/browser/abc")).toThrow(/127\.0\.0\.1/);
      expect(() => validateLoopbackCdpWsUrl("ws://192.168.1.5:9222/devtools/browser/abc")).toThrow(/127\.0\.0\.1/);
      expect(() => validateLoopbackCdpWsUrl("http://127.0.0.1:9222/devtools/browser/abc")).toThrow(/ws:\/\//);
      expect(() => validateLoopbackCdpWsUrl("wss://127.0.0.1:9222/devtools/browser/abc")).toThrow(/ws:\/\//);
      expect(() => validateLoopbackCdpWsUrl("ws://127.0.0.1/devtools/browser/abc")).toThrow(/port/);
      expect(() => validateLoopbackCdpWsUrl("ws://127.0.0.1:9222/")).toThrow(/WebSocket path/);
    });

    it("parses Chrome's 2-line DevToolsActivePort file and rejects malformed contents", () => {
      const parsed = parseDevToolsActivePort(
        "64779\n/devtools/browser/d2556ec2-66ac-49a2-b45a-e0725cca1cad\n",
      );
      expect(parsed).toEqual({
        port: 64779,
        wsPath: "/devtools/browser/d2556ec2-66ac-49a2-b45a-e0725cca1cad",
        wsUrl: "ws://127.0.0.1:64779/devtools/browser/d2556ec2-66ac-49a2-b45a-e0725cca1cad",
      });

      const crlf = parseDevToolsActivePort("9222\r\n/devtools/browser/win-uuid\r\n");
      expect(crlf.wsUrl).toBe("ws://127.0.0.1:9222/devtools/browser/win-uuid");

      expect(() => parseDevToolsActivePort("")).toThrow(/Malformed/);
      expect(() => parseDevToolsActivePort("9222\n")).toThrow(/Malformed/);
      expect(() => parseDevToolsActivePort("notaport\n/devtools/browser/id")).toThrow(/invalid TCP port/);
      expect(() => parseDevToolsActivePort("70000\n/devtools/browser/id")).toThrow(/invalid TCP port/);
      expect(() => parseDevToolsActivePort("9222\ndevtools/browser/id")).toThrow(/invalid WebSocket path/);
    });
  });

  describe("discoverChromeCdpWsUrl", () => {
    it("discovers wsUrl from DevToolsActivePort in userDataDir", async () => {
      const dir = await makeTempDir();
      await writeFile(join(dir, "DevToolsActivePort"), "51234\n/devtools/browser/toggle-uuid-1\n", "utf8");

      const wsUrl = await discoverChromeCdpWsUrl({ userDataDir: dir });
      expect(wsUrl).toBe("ws://127.0.0.1:51234/devtools/browser/toggle-uuid-1");
    });

    it("throws actionable chrome://inspect/#remote-debugging instructions when DevToolsActivePort is missing, without falling back to defaultUserDataDir", async () => {
      const defaultDir = await makeTempDir("bp-default-chrome-");
      const explicitEmptyDir = await makeTempDir("bp-empty-chrome-");
      await writeFile(
        join(defaultDir, "DevToolsActivePort"),
        "9222\n/devtools/browser/must-not-use-default\n",
        "utf8",
      );

      await expect(
        discoverChromeCdpWsUrl(
          { userDataDir: explicitEmptyDir, sessionName: "x-likes" },
          { defaultUserDataDir: defaultDir },
        ),
      ).rejects.toThrow(/chrome:\/\/inspect\/#remote-debugging/);
    });

    it("uses DevToolsActivePort when --remote-debugging-port hits Chrome 144+ toggle HTTP 404, while preferring live /json/version 200 over a stale default DevToolsActivePort", async () => {
      const defaultDir = await makeTempDir();
      await writeFile(join(defaultDir, "DevToolsActivePort"), "9222\n/devtools/browser/toggle-9222\n", "utf8");

      // Toggle mode: /json/version returns 404 -> uses matching DevToolsActivePort
      const toggleUrl = await discoverChromeCdpWsUrl(
        { port: 9222 },
        {
          defaultUserDataDir: defaultDir,
          fetchJsonVersion: async () => ({ status: 404, body: "" }),
        },
      );
      expect(toggleUrl).toBe("ws://127.0.0.1:9222/devtools/browser/toggle-9222");

      // Custom --remote-debugging-port Chrome on 9222: /json/version returns 200 -> prefers live endpoint over stale defaultDir file
      const liveUrl = await discoverChromeCdpWsUrl(
        { port: 9222 },
        {
          defaultUserDataDir: defaultDir,
          fetchJsonVersion: async () => ({
            status: 200,
            body: JSON.stringify({
              webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/live-throwaway-9222",
            }),
          }),
        },
      );
      expect(liveUrl).toBe("ws://127.0.0.1:9222/devtools/browser/live-throwaway-9222");
    });

    it("queries http://127.0.0.1:<port>/json/version when --remote-debugging-port is given without matching DevToolsActivePort, and enforces 127.0.0.1", async () => {
      const emptyDefault = await makeTempDir();
      const okUrl = await discoverChromeCdpWsUrl(
        { port: 9333 },
        {
          defaultUserDataDir: emptyDefault,
          fetchJsonVersion: async (url) => {
            expect(url).toBe("http://127.0.0.1:9333/json/version");
            return {
              status: 200,
              body: JSON.stringify({
                webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/from-json-version",
              }),
            };
          },
        },
      );
      expect(okUrl).toBe("ws://127.0.0.1:9333/devtools/browser/from-json-version");

      // Rejects non-loopback webSocketDebuggerUrl returned by endpoint
      await expect(
        discoverChromeCdpWsUrl(
          { port: 9333 },
          {
            defaultUserDataDir: emptyDefault,
            fetchJsonVersion: async () => ({
              status: 200,
              body: JSON.stringify({
                webSocketDebuggerUrl: "ws://192.168.1.9:9333/devtools/browser/hijack",
              }),
            }),
          },
        ),
      ).rejects.toThrow(/127\.0\.0\.1/);

      // Explains 404 from Chrome's toggle server clearly
      await expect(
        discoverChromeCdpWsUrl(
          { port: 9333 },
          {
            defaultUserDataDir: emptyDefault,
            fetchJsonVersion: async () => ({ status: 404, body: "" }),
          },
        ),
      ).rejects.toThrow(/HTTP 404.*DevToolsActivePort/);
    });

    it("rejects mismatched --remote-debugging-port vs explicit --chrome-user-data-dir DevToolsActivePort", async () => {
      const dir = await makeTempDir();
      await writeFile(join(dir, "DevToolsActivePort"), "55111\n/devtools/browser/uuid\n", "utf8");

      await expect(discoverChromeCdpWsUrl({ userDataDir: dir, port: 9222 })).rejects.toThrow(
        /reports port 55111.*9222/,
      );
    });
  });

  describe("connectRealChrome & session lifecycle", () => {
    it("rejects --relaunch without touching Chrome", async () => {
      const connectSpy = vi.fn();
      await expect(
        connectRealChrome(
          { relaunch: true, wsUrl: "ws://127.0.0.1:9222/devtools/browser/abc" },
          {},
          { connectOverCDP: connectSpy },
        ),
      ).rejects.toThrow(/--relaunch is not supported for real-chrome/);
      expect(connectSpy).not.toHaveBeenCalled();
    });

    it("formats ECONNREFUSED, Allow-dialog timeout, and Deny/close errors clearly", async () => {
      const wsUrl = "ws://127.0.0.1:9222/devtools/browser/abc";

      await expect(
        connectRealChrome(
          { wsUrl, sessionName: "s1" },
          {},
          {
            connectOverCDP: async () => {
              throw new Error("connect ECONNREFUSED 127.0.0.1:9222");
            },
          },
        ),
      ).rejects.toThrow(/Connection refused.*chrome:\/\/inspect\/#remote-debugging/s);

      await expect(
        connectRealChrome(
          { wsUrl, startupTimeoutMs: 5000 },
          {},
          {
            connectOverCDP: async () => {
              throw new Error("Timeout 5000ms exceeded");
            },
          },
        ),
      ).rejects.toThrow(/Allow remote debugging\?.*Allow/);

      await expect(
        connectRealChrome(
          { wsUrl },
          {},
          {
            connectOverCDP: async () => {
              throw new Error("WebSocket error: code 1006");
            },
          },
        ),
      ).rejects.toThrow(/click "Allow" rather than "Deny"/);
    });

    it("opens background tabs only, scopes console/network/tabs strictly to bp-owned tabs, tracks popups, and leaves user tabs open on close", async () => {
      const fake = createFakeCdpBrowser([
        "https://mail.google.com/mail/u/0/?tab=rm#inbox",
        "https://x.com/home?token=secret",
      ]);
      const consoleMessages: Array<{ type: string; text: string; timestamp: number }> = [];
      const networkRequests: Array<{ url: string; method: string; status?: number; timestamp: number }> = [];
      let activeFromHook: Page | undefined;

      const session = await connectRealChrome(
        { wsUrl: "ws://127.0.0.1:9222/devtools/browser/unit-1" },
        {
          consoleMessages,
          networkRequests,
          onActivePageChange: (p) => {
            activeFromHook = p;
          },
        },
        { connectOverCDP: async () => fake.browser },
      );

      // 1. Created strictly with background: true; existing user tabs never focused
      expect(fake.createTargetCalls).toHaveLength(1);
      expect(fake.createTargetCalls[0]).toMatchObject({
        background: true,
        url: expect.stringMatching(/^about:blank#__bp_/),
      });
      expect(fake.pages.every((p) => !p.bringToFrontCalled)).toBe(true);

      // 2. Console & network events on pre-existing user tabs are ignored
      fake.pages[0].emitConsole("log", "USER_GMAIL_SECRET");
      fake.pages[0].emitNetwork("GET", "https://mail.google.com/api/secret");
      expect(consoleMessages).toEqual([]);
      expect(networkRequests).toEqual([]);

      // Events on bp's owned background tab ARE captured
      const bpPage1 = session.currentPage() as unknown as (typeof fake.pages)[number];
      await bpPage1.goto("https://x.com/jv/likes?cursor=abc#top");
      bpPage1.emitConsole("info", "BP_OWNED_LOG");
      bpPage1.emitNetwork("GET", "https://x.com/i/api/graphql/Likes", 200);
      expect(consoleMessages.map((m) => m.text)).toEqual(["BP_OWNED_LOG"]);
      expect(networkRequests.map((r) => `${r.method} ${r.url} ${r.status}`)).toEqual([
        "GET https://x.com/i/api/graphql/Likes 200",
      ]);

      // 3. tabs list includes ONLY bp-owned tabs with redacted URLs (never user Gmail/X tabs)
      const listed1 = await session.tabs({ action: "list" });
      expect(listed1.text).toBe("Tabs (1):\n0: https://x.com/jv/likes [active]");
      expect(listed1.data).toEqual([
        {
          index: 0,
          targetId: "bp-target-1",
          url: "https://x.com/jv/likes",
          owned: true,
          active: true,
        },
      ]);

      // Refuses to close the last bp-owned tab
      await expect(session.tabs({ action: "close", index: 0 })).rejects.toThrow(
        /Cannot close the last bp-owned tab/,
      );

      // 4. tabs new opens another background tab without focusing
      await session.tabs({ action: "new", url: "https://example.com/page2?tok=1#h" });
      expect(fake.createTargetCalls).toHaveLength(2);
      expect(fake.createTargetCalls[1]).toMatchObject({
        background: true,
        url: expect.stringMatching(/^about:blank#__bp_/),
      });
      expect(activeFromHook).toBe(session.currentPage());

      // Switch back to tab 0 without bringToFront
      const switched = await session.tabs({ action: "switch", index: 0 });
      expect(switched.text).toBe("Switched to tab 0: https://x.com/jv/likes");
      expect(fake.pages.every((p) => !p.bringToFrontCalled)).toBe(true);

      // Out-of-range switch/close cannot reach user tabs
      await expect(session.tabs({ action: "switch", index: 5 })).rejects.toThrow(/Invalid tab index/);
      await expect(session.tabs({ action: "close", index: 5 })).rejects.toThrow(/Invalid tab index/);

      // Close bp tab 1 via tabs close
      const secondPageRef = fake.pages.find((p) => p.targetId === "bp-target-2")!;
      await session.tabs({ action: "close", index: 1 });
      expect(secondPageRef.isClosed()).toBe(true);

      // Spawn a popup from bpPage1 -> tracked and cleaned up on session.close()
      const popup = fake.spawnPopupFrom(bpPage1, "https://example.com/popup");
      await new Promise((r) => setTimeout(r, 20));
      expect(popup.isClosed()).toBe(false);

      // 5. Close session -> closes bpPage1 + popup ONLY, never closes context or user tabs!
      await session.close();
      expect(bpPage1.isClosed()).toBe(true);
      expect(popup.isClosed()).toBe(true);
      expect(fake.isContextClosed()).toBe(false);
      expect(fake.isBrowserCdpDetached()).toBe(true);
      expect(fake.isBrowserClosed()).toBe(true);
      expect(fake.pages.map((p) => p.urlValue)).toEqual([
        "https://mail.google.com/mail/u/0/?tab=rm#inbox",
        "https://x.com/home?token=secret",
      ]);
    });

    it("rejects storage save/load, resize, downloads, and electron-eval on real-chrome sessions", async () => {
      const dir = await makeTempDir();
      await writeFile(join(dir, "DevToolsActivePort"), "9222\n/devtools/browser/mock-id\n", "utf8");
      const fake = createFakeCdpBrowser(["https://x.com/home"]);

      // Wire a real-chrome session through SessionManager via connectRealChrome
      const rc = await connectRealChrome(
        { userDataDir: dir, sessionName: "rc-guard" },
        {},
        { connectOverCDP: async () => fake.browser },
      );
      // Register through sessionManager internal map check by testing storageLoad directly first
      await expect(
        actions.storageLoad({ name: "bad-load", domain: "x.com", type: "real-chrome" }),
      ).rejects.toThrow(/storage_load is not supported for real-chrome/);

      await expect(
        sessionManager.createWithStorage("bad- load-2", "real-chrome", false, { cookies: [] }),
      ).rejects.toThrow(/storage_load is not supported for real-chrome/);

      // Inject mock-connected session into sessionManager via monkey-patched create test
      const origCreate = sessionManager.create.bind(sessionManager);
      vi.spyOn(sessionManager, "getOrThrow").mockReturnValueOnce({
        name: "rc-guard",
        type: "real-chrome",
        browser: rc.browser,
        context: rc.context,
        page: rc.currentPage(),
        realChrome: rc,
        createdAt: new Date(),
        lastUsedAt: new Date(),
        consoleMessages: [],
        networkRequests: [],
        downloads: [],
        refMap: {},
      });
      await expect(actions.storageSave({ session: "rc-guard", domain: "x.com" })).rejects.toThrow(
        /storage_save is not supported for real-chrome/,
      );

      const mockSession = {
        name: "rc-guard",
        type: "real-chrome" as const,
        browser: rc.browser,
        context: rc.context,
        page: rc.currentPage(),
        realChrome: rc,
        createdAt: new Date(),
        lastUsedAt: new Date(),
        consoleMessages: [],
        networkRequests: [],
        downloads: [],
        refMap: {},
      };
      const spy = vi.spyOn(sessionManager, "getOrThrow").mockImplementation(() => mockSession);
      try {
        await expect(actions.browserResize({ session: "rc-guard", width: 800, height: 600 })).rejects.toThrow(
          /browser_resize is not supported for real-chrome/,
        );
        await expect(actions.browserDownloads({ session: "rc-guard" })).rejects.toThrow(
          /browser_downloads is not supported for real-chrome/,
        );
        await expect(
          actions.browserSaveDownload({ session: "rc-guard", savePath: "/tmp/out.bin" }),
        ).rejects.toThrow(/browser_save_download is not supported for real-chrome/);
        await expect(
          actions.electronEvaluate({ session: "rc-guard", script: "return 1" }),
        ).rejects.toThrow(/electron_evaluate is not supported for real-chrome/);
      } finally {
        spy.mockRestore();
        void origCreate;
        await rc.close();
      }
    });
  });
});

function closeTargetCallsHas(calls: string[], expected: string): boolean {
  return calls.includes(expected);
}
