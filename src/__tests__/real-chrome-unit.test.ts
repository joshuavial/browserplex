import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { decodeFrame, encodeFrame } from "../core/tauri.js";
import {
  connectRealChrome,
  defaultChromeUserDataDir,
  defaultFetchJsonVersion,
  discoverChromeCdpWsUrl,
  parseDevToolsActivePort,
  validateLoopbackCdpWsUrl,
} from "../core/real-chrome.js";
import { sessionManager } from "../core/sessions.js";
import * as actions from "../core/actions.js";

interface RecordedCdpCommand {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

/**
 * Minimal loopback RFC 6455 WebSocket server speaking Chrome DevTools Protocol (CDP)
 * so unit tests verify the wire-level CDP filter proxy (`startLocalCdpFilterProxy`)
 * without launching real Chrome.
 */
async function startFakeChromeCdpServer(options?: {
  initialTargets?: Array<{ targetId: string; type: string; url: string; openerId?: string }>;
  rejectHandshake?: boolean;
  stallHandshake?: boolean;
  onCloseTarget?: (targetId: string, helpers: { emitTargetAndAttach: (t: { targetId: string; type: string; url: string; openerId?: string }) => void }) => void;
}) {
  const recorded: RecordedCdpCommand[] = [];
  const sockets = new Set<Socket>();
  const targets: Array<{ targetId: string; type: string; url: string; openerId?: string; sessionId?: string }> = (
    options?.initialTargets ?? [
      { targetId: "user-tab-1", type: "page", url: "https://mail.google.com/mail/u/0/?tab=rm#inbox" },
      { targetId: "user-tab-2", type: "page", url: "https://x.com/home?token=secret" },
      { targetId: "ext-sw-1", type: "service_worker", url: "chrome-extension://abc/sw.js" },
    ]
  ).map((t) => ({ ...t }));

  let targetSeq = 1;
  let sessionSeq = 1;
  let discoverEnabled = false;

  const sendJson = (conn: Socket, payload: Record<string, unknown>) => {
    if (!conn.destroyed && conn.writable) {
      conn.write(encodeFrame(JSON.stringify(payload)));
    }
  };

  const broadcast = (payload: Record<string, unknown>) => {
    for (const sock of sockets) {
      sendJson(sock, payload);
    }
  };

  const emitTargetAndAttach = (t: { targetId: string; type: string; url: string; openerId?: string }) => {
    targets.push({ ...t });
    if (discoverEnabled) {
      broadcast({
        method: "Target.targetCreated",
        params: {
          targetInfo: {
            targetId: t.targetId,
            type: t.type,
            title: t.url,
            url: t.url,
            attached: false,
            browserContextId: "default-ctx-1",
            ...(t.openerId ? { openerId: t.openerId } : {}),
          },
        },
      });
    }
  };

  const server: Server = createServer((conn) => {
    conn.once("data", (chunk) => {
      if (options?.stallHandshake) {
        sockets.add(conn);
        conn.on("close", () => sockets.delete(conn));
        return;
      }
      if (options?.rejectHandshake) {
        conn.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        conn.destroy();
        return;
      }
      const req = chunk.toString("utf8");
      const key = req.match(/^Sec-WebSocket-Key:\s*(.+)$/im)?.[1]?.trim();
      if (!key) {
        conn.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      conn.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));

      let buf = Buffer.alloc(0);
      conn.on("data", (data) => {
        buf = Buffer.concat([buf, data]);
        while (buf.length > 0) {
          const frame = decodeFrame(buf);
          if (!frame) break;
          buf = buf.subarray(frame.bytes);
          if (frame.close) {
            conn.end();
            return;
          }
          if (!frame.text) continue;
          const cmd = JSON.parse(frame.text) as RecordedCdpCommand;
          recorded.push({
            id: cmd.id,
            method: cmd.method,
            params: cmd.params ?? {},
            ...(cmd.sessionId ? { sessionId: cmd.sessionId } : {}),
          });

          const reply = (result: Record<string, unknown> = {}) => {
            sendJson(conn, {
              id: cmd.id,
              ...(cmd.sessionId ? { sessionId: cmd.sessionId } : {}),
              result,
            });
          };

          switch (cmd.method) {
            case "Browser.getVersion":
              reply({
                protocolVersion: "1.3",
                product: "Chrome/158.0.8127.108",
                userAgent: "Mozilla/5.0 Chrome/158.0.0.0",
              });
              break;
            case "Target.createTarget": {
              const tid = `bp-target-${targetSeq++}`;
              const url = String(cmd.params?.url ?? "about:blank");
              emitTargetAndAttach({ targetId: tid, type: "page", url });
              reply({ targetId: tid });
              break;
            }
            case "Target.setDiscoverTargets": {
              discoverEnabled = Boolean(cmd.params?.discover);
              if (discoverEnabled) {
                for (const t of targets) {
                  sendJson(conn, {
                    method: "Target.targetCreated",
                    params: {
                      targetInfo: {
                        targetId: t.targetId,
                        type: t.type,
                        title: t.url,
                        url: t.url,
                        attached: Boolean(t.sessionId),
                        browserContextId: "default-ctx-1",
                        ...(t.openerId ? { openerId: t.openerId } : {}),
                      },
                    },
                  });
                }
              }
              reply({});
              break;
            }
            case "Target.attachToTarget": {
              const tid = String(cmd.params?.targetId ?? "");
              const found = targets.find((t) => t.targetId === tid);
              if (!found) {
                sendJson(conn, { id: cmd.id, error: { code: -32602, message: "No target with given id found" } });
                break;
              }
              const sid = found.sessionId ?? `chrome-sess-${sessionSeq++}`;
              found.sessionId = sid;
              sendJson(conn, {
                method: "Target.attachedToTarget",
                params: {
                  sessionId: sid,
                  targetInfo: {
                    targetId: found.targetId,
                    type: found.type,
                    title: found.url,
                    url: found.url,
                    attached: true,
                    browserContextId: "default-ctx-1",
                    ...(found.openerId ? { openerId: found.openerId } : {}),
                  },
                  waitingForDebugger: false,
                },
              });
              reply({ sessionId: sid });
              break;
            }
            case "Target.setAutoAttach": {
              reply({});
              break;
            }
            case "Target.detachFromTarget": {
              const sid = String(cmd.params?.sessionId ?? "");
              const found = targets.find((t) => t.sessionId === sid);
              sendJson(conn, {
                method: "Target.detachedFromTarget",
                params: { sessionId: sid, targetId: found?.targetId ?? "" },
              });
              reply({});
              break;
            }
            case "Target.closeTarget": {
              const tid = String(cmd.params?.targetId ?? "");
              options?.onCloseTarget?.(tid, { emitTargetAndAttach });
              const idx = targets.findIndex((t) => t.targetId === tid);
              if (idx >= 0) {
                const [removed] = targets.splice(idx, 1);
                if (removed.sessionId) {
                  sendJson(conn, {
                    method: "Target.detachedFromTarget",
                    params: { sessionId: removed.sessionId, targetId: removed.targetId },
                  });
                }
              }
              reply({ success: true });
              break;
            }
            case "Target.getTargets": {
              reply({
                targetInfos: targets.map((t) => ({
                  targetId: t.targetId,
                  type: t.type,
                  title: t.url,
                  url: t.url,
                  attached: Boolean(t.sessionId),
                  browserContextId: "default-ctx-1",
                  ...(t.openerId ? { openerId: t.openerId } : {}),
                })),
              });
              break;
            }
            default:
              reply({});
              break;
          }
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const wsUrl = `ws://127.0.0.1:${port}/devtools/browser/fake-chrome-uuid`;

  return {
    port,
    wsUrl,
    recorded,
    targets,
    emitTargetAndAttach,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/**
 * Lightweight Playwright-side client connected TO `proxy.localWsUrl` so unit tests
 * exercise the real `LocalCdpFilterProxy` WebSocket framing & filtering end-to-end.
 */
async function connectFakePlaywrightToProxy(localWsUrl: string): Promise<{
  browser: Browser;
  pages: Array<FakePlaywrightPage>;
  rawClientEvents: Array<Record<string, unknown>>;
  sendRawFromClient: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>;
}> {
  const ws = new WebSocket(localWsUrl);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", () => rej(new Error("Fake PW ws error")), { once: true });
  });

  let seq = 1;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const rawClientEvents: Array<Record<string, unknown>> = [];
  const initScripts: string[] = [];

  class FakePlaywrightPage extends EventEmitter {
    urlValue: string;
    targetId: string;
    sessionId: string;
    closed = false;

    constructor(targetId: string, sessionId: string, url: string) {
      super();
      this.targetId = targetId;
      this.sessionId = sessionId;
      this.urlValue = url;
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

    async evaluate(fnOrScript: unknown) {
      if (typeof fnOrScript === "function" && String(fnOrScript).includes("replaceState")) {
        this.urlValue = "about:blank";
        return undefined;
      }
      return { ok: true, initScriptsCount: initScripts.length };
    }

    async close() {
      if (this.closed) return;
      await sendRaw("Target.closeTarget", { targetId: this.targetId });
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

  const pages: FakePlaywrightPage[] = [];
  const ctxEmitter = new EventEmitter();

  const sendRaw = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> => {
    const id = seq++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  };

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
    if (typeof msg.id === "number") {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (msg.error) {
          p.reject(new Error((msg.error as { message?: string })?.message || "CDP error"));
        } else {
          p.resolve((msg.result as Record<string, unknown>) ?? {});
        }
      }
      return;
    }
    rawClientEvents.push(msg);
    if (msg.method === "Target.attachedToTarget" && !msg.sessionId) {
      const params = (msg.params as Record<string, unknown>) ?? {};
      const sid = String(params.sessionId ?? "");
      const ti = (params.targetInfo as Record<string, unknown>) ?? {};
      const tid = String(ti.targetId ?? "");
      const url = String(ti.url ?? "about:blank");
      if (ti.type === "page") {
        // Simulate Playwright's CRPage initialization calls!
        void sendRaw("Page.enable", {}, sid).catch(() => {});
        void sendRaw("Runtime.enable", {}, sid).catch(() => {});
        void sendRaw(
          "Emulation.setEmulatedMedia",
          { media: "", features: [{ name: "prefers-color-scheme", value: "light" }] },
          sid,
        ).catch(() => {});
        const fp = new FakePlaywrightPage(tid, sid, url);
        pages.push(fp);
        ctxEmitter.emit("page", fp);
      }
    }
  });

  // Simulate Playwright's CRBrowser.connect sequence (including Browser.setDownloadBehavior!)
  await sendRaw("Browser.getVersion");
  await sendRaw("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    downloadPath: "/tmp/playwright-artifacts-should-be-blocked",
    eventsEnabled: true,
  });
  await sendRaw("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });

  const context = Object.assign(ctxEmitter, {
    pages: () => [...pages] as unknown as Page[],
    addInitScript: async (script: string) => {
      initScripts.push(script);
    },
    close: async () => {
      throw new Error("defaultContext.close() must never be called on real-chrome");
    },
  }) as unknown as BrowserContext;

  const browser = {
    contexts: () => [context],
    close: async () => {
      ws.close();
    },
  } as unknown as Browser;

  return { browser, pages, rawClientEvents, sendRawFromClient: sendRaw };
}

describe("real-chrome unit tests", () => {
  const tempDirs: string[] = [];
  const cleanupFns: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await sessionManager.destroyAll();
    while (cleanupFns.length > 0) {
      await cleanupFns.pop()!().catch(() => {});
    }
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

  describe("discoverChromeCdpWsUrl & HTTP redirect boundary", () => {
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

      const toggleUrl = await discoverChromeCdpWsUrl(
        { port: 9222 },
        {
          defaultUserDataDir: defaultDir,
          fetchJsonVersion: async () => ({ status: 404, body: "" }),
        },
      );
      expect(toggleUrl).toBe("ws://127.0.0.1:9222/devtools/browser/toggle-9222");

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

    it("refuses HTTP redirects on /json/version (redirect: 'error') without making any follow-up request", async () => {
      const emptyDefault = await makeTempDir();
      let redirectTargetHits = 0;

      const targetSrv = http.createServer((_req, res) => {
        redirectTargetHits++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/browser/evil" }));
      });
      await new Promise<void>((r) => targetSrv.listen(0, "127.0.0.1", () => r()));
      cleanupFns.push(() => new Promise<void>((r) => targetSrv.close(() => r())));
      const targetPort = (targetSrv.address() as AddressInfo).port;

      const redirector = http.createServer((_req, res) => {
        res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/json/version` });
        res.end();
      });
      await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", () => r()));
      cleanupFns.push(() => new Promise<void>((r) => redirector.close(() => r())));
      const redirectPort = (redirector.address() as AddressInfo).port;

      await expect(
        discoverChromeCdpWsUrl({ port: redirectPort }, { defaultUserDataDir: emptyDefault }),
      ).rejects.toThrow(/Could not reach Chrome CDP endpoint/);
      expect(redirectTargetHits).toBe(0);

      await expect(defaultFetchJsonVersion("http://localhost:9222/json/version", 1000)).rejects.toThrow(
        /127\.0\.0\.1/,
      );
    });

    it("rejects mismatched --remote-debugging-port vs explicit --chrome-user-data-dir DevToolsActivePort", async () => {
      const dir = await makeTempDir();
      await writeFile(join(dir, "DevToolsActivePort"), "55111\n/devtools/browser/uuid\n", "utf8");

      await expect(discoverChromeCdpWsUrl({ userDataDir: dir, port: 9222 })).rejects.toThrow(
        /reports port 55111.*9222/,
      );
    });
  });

  describe("connectRealChrome & wire-level CDP filter proxy", () => {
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

    it("formats ECONNREFUSED, Allow-dialog timeout, and Deny/403 close errors clearly", async () => {
      // Unused local TCP port -> ECONNREFUSED
      const closedSrv = createServer();
      await new Promise<void>((r) => closedSrv.listen(0, "127.0.0.1", () => r()));
      const unusedPort = (closedSrv.address() as AddressInfo).port;
      await new Promise<void>((r) => closedSrv.close(() => r()));

      await expect(
        connectRealChrome({ wsUrl: `ws://127.0.0.1:${unusedPort}/devtools/browser/stale` }),
      ).rejects.toThrow(/Connection refused|closed or rejected.*chrome:\/\/inspect\/#remote-debugging|Allow/s);

      // Stalled handshake -> Allow-dialog timeout
      const stalled = await startFakeChromeCdpServer({ stallHandshake: true });
      cleanupFns.push(() => stalled.close());
      await expect(
        connectRealChrome({ wsUrl: stalled.wsUrl, startupTimeoutMs: 250 }),
      ).rejects.toThrow(/Allow remote debugging\?.*Allow/);

      // 403 / closed handshake -> Deny hint
      const denied = await startFakeChromeCdpServer({ rejectHandshake: true });
      cleanupFns.push(() => denied.close());
      await expect(connectRealChrome({ wsUrl: denied.wsUrl, startupTimeoutMs: 2_000 })).rejects.toThrow(
        /click "Allow" rather than "Deny"/,
      );
    });

    it("isolates pre-existing user tabs at the CDP wire layer, blocks Browser.setDownloadBehavior / bringToFront / setWindowBounds / Browser.close, and drains late teardown popups", async () => {
      let emittedLatePopup = false;
      const fakeChrome = await startFakeChromeCdpServer({
        onCloseTarget: (tid, { emitTargetAndAttach }) => {
          // Simulate a popup arriving mid-teardown while bp-target-1 is closing (Astra P2 #5)!
          if (tid === "bp-target-1" && !emittedLatePopup) {
            emittedLatePopup = true;
            emitTargetAndAttach({
              targetId: "late-teardown-popup-99",
              type: "page",
              url: "https://example.com/late-popup",
              openerId: "bp-target-1",
            });
          }
        },
      });
      cleanupFns.push(() => fakeChrome.close());

      let pwClient!: Awaited<ReturnType<typeof connectFakePlaywrightToProxy>>;
      const consoleMessages: Array<{ type: string; text: string; timestamp: number }> = [];
      const networkRequests: Array<{ url: string; method: string; status?: number; timestamp: number }> = [];

      const session = await connectRealChrome(
        { wsUrl: fakeChrome.wsUrl },
        { consoleMessages, networkRequests },
        {
          connectOverCDP: async (proxyWsUrl) => {
            pwClient = await connectFakePlaywrightToProxy(proxyWsUrl);
            return pwClient.browser;
          },
        },
      );

      // Allow detached upstream commands to flush
      await new Promise((r) => setTimeout(r, 50));

      // 1. P1 #1: Browser.setDownloadBehavior was sent by Playwright, intercepted by proxy, NEVER reached Chrome!
      expect(fakeChrome.recorded.some((c) => c.method === "Browser.setDownloadBehavior")).toBe(false);

      // 2. P1 #2: Playwright saw ONLY bp-target-1, NEVER user-tab-1, user-tab-2, or ext-sw-1!
      expect(pwClient.pages.map((p) => p.targetId)).toEqual(["bp-target-1"]);

      // Verify zero Page.enable / Runtime.enable / Emulation.setEmulatedMedia reached user-tab-1 or user-tab-2!
      const userCommands = fakeChrome.recorded.filter(
        (c) =>
          c.sessionId &&
          c.sessionId !== pwClient.pages[0].sessionId &&
          c.method !== "Runtime.runIfWaitingForDebugger",
      );
      expect(userCommands).toEqual([]);

      // Root Target.setAutoAttach was NEVER sent to Chrome — only owned targets were attached via Target.attachToTarget!
      expect(fakeChrome.recorded.some((c) => c.method === "Target.setAutoAttach" && !c.sessionId)).toBe(false);
      expect(
        fakeChrome.recorded
          .filter((c) => c.method === "Target.attachToTarget")
          .map((c) => c.params.targetId),
      ).toEqual(["bp-target-1"]);

      // 3. P1 #3: Page.bringToFront, Target.activateTarget, Browser.close, and Browser.setWindowBounds are blocked at proxy!
      await pwClient.sendRawFromClient("Page.bringToFront", {}, pwClient.pages[0].sessionId);
      await pwClient.sendRawFromClient("Target.activateTarget", { targetId: "bp-target-1" });
      await pwClient.sendRawFromClient("Browser.close");
      await expect(pwClient.sendRawFromClient("Browser.setWindowBounds", { windowId: 1 })).rejects.toThrow(
        /refuses Browser\.setWindowBounds/,
      );
      expect(fakeChrome.recorded.some((c) => c.method === "Page.bringToFront")).toBe(false);
      expect(fakeChrome.recorded.some((c) => c.method === "Target.activateTarget")).toBe(false);
      expect(fakeChrome.recorded.some((c) => c.method === "Browser.close")).toBe(false);
      expect(fakeChrome.recorded.some((c) => c.method === "Browser.setWindowBounds")).toBe(false);

      // 4. Tabs list/new/switch/close work strictly on bp-owned tabs with URL redaction
      await pwClient.pages[0].goto("https://x.com/jv/likes?cursor=123#top");
      const listed = await session.tabs({ action: "list" });
      expect(listed.text).toBe("Tabs (1):\n0: https://x.com/jv/likes [active]");

      await session.tabs({ action: "new", url: "https://example.com/second?secret=xyz" });
      expect(
        fakeChrome.recorded
          .filter((c) => c.method === "Target.createTarget")
          .every((c) => c.params.background === true),
      ).toBe(true);

      await session.tabs({ action: "close", index: 1 });

      // 5. P2 #5: Close session -> emits `late-teardown-popup-99` mid-close; proxy drains and closes it too!
      await session.close();
      expect(emittedLatePopup).toBe(true);
      expect(fakeChrome.targets.map((t) => t.targetId)).toEqual(["user-tab-1", "user-tab-2", "ext-sw-1"]);
    });

    it("rejects storage save/load, resize, downloads, and electron-eval on real-chrome sessions", async () => {
      const fakeChrome = await startFakeChromeCdpServer();
      cleanupFns.push(() => fakeChrome.close());

      await expect(
        actions.storageLoad({ name: "bad-load", domain: "x.com", type: "real-chrome" }),
      ).rejects.toThrow(/storage_load is not supported for real-chrome/);

      await expect(
        sessionManager.createWithStorage("bad-load-2", "real-chrome", false, { cookies: [] }),
      ).rejects.toThrow(/storage_load is not supported for real-chrome/);

      const rc = await connectRealChrome(
        { wsUrl: fakeChrome.wsUrl },
        {},
        {
          connectOverCDP: async (proxyWsUrl) => (await connectFakePlaywrightToProxy(proxyWsUrl)).browser,
        },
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
        await expect(actions.storageSave({ session: "rc-guard", domain: "x.com" })).rejects.toThrow(
          /storage_save is not supported for real-chrome/,
        );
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
        await rc.close();
      }
    });
  });
});
