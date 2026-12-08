import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeFrame, encodeFrame } from "../core/tauri.js";
import {
  buildKeyChordActions,
  connectRealFirefox,
  defaultFindProfileOwnerPids,
  defaultStartFirefoxBackground,
  deserializeBidiValue,
  discoverBidiWsUrls,
  parseProfilesIni,
  protectedRealFirefoxPids,
  RealFirefoxRestoreError,
  resolveDefaultProfileFromIni,
  resolveLsofBinary,
  validateLoopbackWsUrl,
  type RealFirefoxSession,
} from "../core/real-firefox.js";
import { findOrphans, listProcesses, updateLedger } from "../core/reaper.js";
import { sessionManager } from "../core/sessions.js";
import * as actions from "../core/actions.js";

const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l2f5WQAAAABJRU5ErkJggg==";

interface RecordedBidiCommand {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

const UPLOAD_NODE_RETURN = "return found.element";
const UPLOAD_SHARED_ID = "shared-file-input";

function isUploadProbe(cmd: RecordedBidiCommand): boolean {
  return cmd.method === "script.callFunction" && String(cmd.params.functionDeclaration).includes(UPLOAD_NODE_RETURN);
}

function requireRealFirefox(name: string): RealFirefoxSession {
  const rf = sessionManager.getOrThrow(name).realFirefox;
  if (!rf || rf.kind !== "real-firefox") {
    throw new Error(`expected real-firefox session ${name}`);
  }
  return rf;
}

function hiddenFileInputFromProbe(source: string): { marker: string } | null {
  const file = {
    nodeType: 1,
    hidden: false,
    tagName: "INPUT",
    marker: "hidden-file",
    getAttribute(name: string) {
      return name === "type" ? "file" : null;
    },
    getBoundingClientRect() {
      return { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 };
    },
    parentElement: null,
  };
  return vm.runInNewContext(`(${source})(spec)`, {
    spec: { kind: "css", selector: "input[type=file]" },
    document: {
      querySelectorAll(selector: string) {
        return selector === "input[type=file]" ? [file] : [];
      },
    },
    window: {
      getComputedStyle() {
        return { display: "none", visibility: "visible", opacity: "0" };
      },
    },
  }) as { marker: string } | null;
}

/**
 * Minimal loopback RFC 6455 WebSocket server speaking WebDriver BiDi for unit tests.
 */
async function startFakeBidiServer(options?: {
  initialTabs?: Array<{ context: string; url: string }>;
  docHidden?: boolean;
  delayCreateTabNumber?: number;
  delaySubscribeContext?: string;
  onCommand?: (cmd: RecordedBidiCommand) => Record<string, unknown> | undefined;
  holdCommand?: (cmd: RecordedBidiCommand) => boolean;
}) {
  const recorded: RecordedBidiCommand[] = [];
  const held: Array<{ conn: Socket; cmd: RecordedBidiCommand }> = [];
  const sockets = new Set<Socket>();
  const tabs: Array<{ context: string; url: string; background?: boolean }> = (
    options?.initialTabs ?? [{ context: "user-tab-1", url: "https://x.com/home" }]
  ).map((t) => ({ ...t }));
  let tabSeq = 1;
  let scrollY = 0;
  let inputValue = "existing";
  let clickedCount = 0;
  const docHidden = options?.docHidden ?? false;

  let releaseDelayedCreate: (() => void) | undefined;
  let delayedCreateArrivedResolve: (() => void) | undefined;
  const delayedCreateArrived = new Promise<void>((r) => {
    delayedCreateArrivedResolve = r;
  });

  let releaseDelayedSubscribe: (() => void) | undefined;
  let delayedSubscribeArrivedResolve: (() => void) | undefined;
  const delayedSubscribeArrived = new Promise<void>((r) => {
    delayedSubscribeArrivedResolve = r;
  });

  const broadcast = (payload: Record<string, unknown>) => {
    const frame = encodeFrame(JSON.stringify(payload));
    for (const sock of sockets) {
      if (!sock.destroyed) sock.write(frame);
    }
  };

  const server: Server = createServer((conn) => {
    conn.once("data", (chunk) => {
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
          const cmd = JSON.parse(frame.text) as RecordedBidiCommand;
          recorded.push(cmd);

          if (options?.holdCommand?.(cmd)) {
            held.push({ conn, cmd });
            continue;
          }

          const custom = options?.onCommand?.(cmd);
          if (custom) {
            conn.write(encodeFrame(JSON.stringify(custom)));
            continue;
          }

          const reply = (result: Record<string, unknown>) => {
            if (!conn.destroyed) {
              conn.write(encodeFrame(JSON.stringify({ type: "success", id: cmd.id, result })));
            }
          };

          switch (cmd.method) {
            case "session.new":
              reply({
                sessionId: "fake-bidi-session-1",
                capabilities: { browserName: "firefox", "moz:processID": 99991 },
              });
              break;
            case "session.subscribe": {
              const ctxs = (cmd.params.contexts as string[] | undefined) ?? [];
              if (options?.delaySubscribeContext && ctxs.includes(options.delaySubscribeContext)) {
                releaseDelayedSubscribe = () => reply({ subscription: "sub-delayed" });
                delayedSubscribeArrivedResolve?.();
              } else {
                reply({ subscription: "sub-1" });
              }
              break;
            }
            case "session.end":
              reply({});
              break;
            case "browsingContext.create": {
              const num = tabSeq++;
              const ctx = `bp-tab-${num}`;
              const finishCreate = () => {
                tabs.push({ context: ctx, url: "about:blank", background: Boolean(cmd.params.background) });
                reply({ context: ctx });
              };
              if (options?.delayCreateTabNumber === num) {
                releaseDelayedCreate = finishCreate;
                delayedCreateArrivedResolve?.();
              } else {
                finishCreate();
              }
              break;
            }
            case "browsingContext.getTree": {
              const root = typeof cmd.params.root === "string" ? cmd.params.root : undefined;
              const list = root ? tabs.filter((t) => t.context === root) : tabs;
              reply({
                contexts: list.map((t) => ({
                  context: t.context,
                  url: t.url,
                  children: [],
                })),
              });
              break;
            }
            case "browsingContext.navigate": {
              const ctx = String(cmd.params.context);
              const url = String(cmd.params.url);
              const found = tabs.find((t) => t.context === ctx);
              if (found) found.url = url;
              reply({ navigation: "nav-1", url });
              break;
            }
            case "browsingContext.traverseHistory": {
              const ctx = String(cmd.params.context);
              const found = tabs.find((t) => t.context === ctx);
              if (found) found.url = "http://127.0.0.1:8080/prev";
              reply({});
              break;
            }
            case "browsingContext.close": {
              const ctx = String(cmd.params.context);
              const idx = tabs.findIndex((t) => t.context === ctx);
              if (idx >= 0) tabs.splice(idx, 1);
              reply({});
              break;
            }
            case "browsingContext.captureScreenshot":
              reply({ data: ONE_PIXEL_PNG_B64 });
              break;
            case "input.performActions": {
              const acts = (cmd.params.actions as Array<Record<string, unknown>>) ?? [];
              for (const src of acts) {
                if (src.type === "pointer") {
                  const steps = (src.actions as Array<Record<string, unknown>>) ?? [];
                  if (steps.some((s) => s.type === "pointerDown")) {
                    clickedCount++;
                  }
                } else if (src.type === "key") {
                  const steps = (src.actions as Array<{ type: string; value: string }>) ?? [];
                  const chars = Array.from(inputValue);
                  for (const s of steps) {
                    if (s.type !== "keyDown") continue;
                    if (s.value === "\uE003") {
                      chars.pop();
                    } else if (s.value !== "\uE007" && s.value.codePointAt(0)! < 0xe000) {
                      chars.push(s.value);
                    }
                  }
                  inputValue = chars.join("");
                } else if (src.type === "wheel") {
                  if (!docHidden) {
                    const steps = (src.actions as Array<{ deltaY?: number }>) ?? [];
                    for (const s of steps) scrollY += s.deltaY ?? 0;
                  }
                }
              }
              reply({});
              break;
            }
            case "input.releaseActions":
              reply({});
              break;
            case "input.setFiles":
              reply({});
              break;
            case "script.evaluate": {
              const expr = String(cmd.params.expression);
              if (expr === "throw new Error('boom')") {
                reply({ type: "exception", exceptionDetails: { text: "Error: boom" } });
              } else if (expr === "undefined") {
                reply({ type: "success", result: { type: "undefined" } });
              } else {
                reply({
                  type: "success",
                  result: {
                    type: "object",
                    value: [
                      ["clicked", { type: "number", value: clickedCount }],
                      ["typed", { type: "string", value: inputValue }],
                      ["scrollY", { type: "number", value: scrollY }],
                    ],
                  },
                });
              }
              break;
            }
            case "script.callFunction": {
              const fn = String(cmd.params.functionDeclaration);
              if (fn.includes("let refCounter = 0;")) {
                reply({
                  type: "success",
                  result: {
                    type: "object",
                    value: [
                      ["title", { type: "string", value: "Fake Likes" }],
                      ["url", { type: "string", value: "https://x.com/jv/likes" }],
                      [
                        "tree",
                        {
                          type: "string",
                          value: '- heading "Likes" [ref=e1] [level=1]\n- button "Like" [ref=e2]\n- textbox "Search" [ref=e3]',
                        },
                      ],
                      [
                        "refs",
                        {
                          type: "object",
                          value: [
                            ["e1", { type: "object", value: [["role", { type: "string", value: "heading" }], ["name", { type: "string", value: "Likes" }]] }],
                            ["e2", { type: "object", value: [["role", { type: "string", value: "button" }], ["name", { type: "string", value: "Like" }]] }],
                            ["e3", { type: "object", value: [["role", { type: "string", value: "textbox" }], ["name", { type: "string", value: "Search" }]] }],
                          ],
                        },
                      ],
                    ],
                  },
                });
              } else if (fn.includes('status: "ok"')) {
                reply({
                  type: "success",
                  result: {
                    type: "object",
                    value: [
                      ["status", { type: "string", value: "ok" }],
                      ["x", { type: "number", value: 120 }],
                      ["y", { type: "number", value: 240 }],
                      ["valueLength", { type: "number", value: Array.from(inputValue).length }],
                      ["tagName", { type: "string", value: "input" }],
                    ],
                  },
                });
              } else if (fn.includes("w: Math.max(100")) {
                reply({
                  type: "success",
                  result: {
                    type: "object",
                    value: [
                      ["w", { type: "number", value: 1024 }],
                      ["h", { type: "number", value: 768 }],
                    ],
                  },
                });
              } else if (fn.includes("docHidden:")) {
                reply({
                  type: "success",
                  result: {
                    type: "object",
                    value: [
                      ["sx", { type: "number", value: 0 }],
                      ["sy", { type: "number", value: scrollY }],
                      ["docHidden", { type: "boolean", value: docHidden }],
                    ],
                  },
                });
              } else if (fn.includes("document.readyState")) {
                reply({ type: "success", result: { type: "string", value: "complete" } });
              } else if (fn.includes("desired ===")) {
                reply({ type: "success", result: { type: "boolean", value: true } });
              } else if (fn.includes(UPLOAD_NODE_RETURN)) {
                reply({
                  type: "success",
                  result: {
                    type: "node",
                    sharedId: UPLOAD_SHARED_ID,
                    value: { nodeType: 1, localName: "input" },
                  },
                  realm: "realm-1",
                });
              } else {
                reply({
                  type: "success",
                  result: {
                    type: "object",
                    value: [
                      ["ok", { type: "boolean", value: true }],
                      ["title", { type: "string", value: "Fake Likes" }],
                      ["url", { type: "string", value: "https://x.com/jv/likes" }],
                      ["text", { type: "string", value: "Visible page body text" }],
                    ],
                  },
                });
              }
              break;
            }
            default:
              conn.write(
                encodeFrame(
                  JSON.stringify({ type: "error", id: cmd.id, error: "unknown command", message: cmd.method }),
                ),
              );
          }
        }
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as { port: number }).port);
    });
  });

  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}/session`,
    recorded,
    tabs,
    releaseHeld(build: (cmd: RecordedBidiCommand) => Record<string, unknown>) {
      const item = held.shift();
      if (!item) throw new Error("no held BiDi command");
      if (!item.conn.destroyed) item.conn.write(encodeFrame(JSON.stringify(build(item.cmd))));
    },
    broadcast,
    delayedCreateArrived,
    releaseDelayedCreate: () => releaseDelayedCreate?.(),
    delayedSubscribeArrived,
    releaseDelayedSubscribe: () => releaseDelayedSubscribe?.(),
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe("real-firefox unit tests (loopback, discovery, relaunch guard, BiDi mapping, races, reaper)", () => {
  const tempDirs: string[] = [];
  const fakeServers: Array<{ close: () => Promise<void> }> = [];
  const spawnedPidsToClean: number[] = [];

  afterEach(async () => {
    await sessionManager.destroyAll();
    while (fakeServers.length > 0) {
      await fakeServers.pop()!.close();
    }
    while (spawnedPidsToClean.length > 0) {
      const pid = spawnedPidsToClean.pop()!;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already gone
      }
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
    protectedRealFirefoxPids.clear();
  });

  it("enforces 127.0.0.1-only WebSocket URLs", () => {
    expect(validateLoopbackWsUrl("ws://127.0.0.1:9222/session")).toBe("ws://127.0.0.1:9222/session");
    expect(validateLoopbackWsUrl("ws://127.0.0.1:9222")).toBe("ws://127.0.0.1:9222/session");
    expect(() => validateLoopbackWsUrl("ws://localhost:9222/session")).toThrow(/only to 127\.0\.0\.1/);
    expect(() => validateLoopbackWsUrl("ws://0.0.0.0:9222/session")).toThrow(/only to 127\.0\.0\.1/);
    expect(() => validateLoopbackWsUrl("ws://[::1]:9222/session")).toThrow(/only to 127\.0\.0\.1/);
    expect(() => validateLoopbackWsUrl("ws://192.168.1.10:9222/session")).toThrow(/only to 127\.0\.0\.1/);
    expect(() => validateLoopbackWsUrl("http://127.0.0.1:9222/session")).toThrow(/ws:\/\//);
  });

  it("discovers BiDi endpoint from profiles.ini + WebDriverBiDiServer.json and rejects non-127.0.0.1 hosts", async () => {
    const root = await mkdtemp(join(tmpdir(), "bp-ff-profiles-"));
    tempDirs.push(root);
    const profA = join(root, "Profiles", "aaaa.default");
    const profB = join(root, "Profiles", "bbbb.default-release");
    await mkdir(profA, { recursive: true });
    await mkdir(profB, { recursive: true });

    await writeFile(
      join(root, "profiles.ini"),
      ["[Profile0]", "Name=default", "IsRelative=1", "Path=Profiles/aaaa.default", "", "[Profile1]", "Name=release", "IsRelative=1", "Path=Profiles/bbbb.default-release"].join("\n"),
    );
    expect(parseProfilesIni(await readFile(join(root, "profiles.ini"), "utf8"), root)).toEqual([
      profA,
      profB,
    ]);

    await writeFile(join(profA, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: 51111 }));
    await writeFile(join(profB, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: 52222 }));
    await writeFile(join(profB, ".parentlock"), "");

    const urls = await discoverBidiWsUrls({}, root);
    expect(urls[0]).toBe("ws://127.0.0.1:52222/session");
    expect(urls[1]).toBe("ws://127.0.0.1:51111/session");
    expect(urls).toContain("ws://127.0.0.1:9222/session");

    await writeFile(join(profB, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "0.0.0.0", ws_port: 52222 }));
    await expect(discoverBidiWsUrls({ profileDir: profB }, root)).rejects.toThrow(/Refusing non-loopback/);
  });

  it("never relaunches Firefox without explicit --relaunch and gives a clear relaunch hint", async () => {
    const emptyProfile = await mkdtemp(join(tmpdir(), "bp-ff-nop-"));
    tempDirs.push(emptyProfile);
    const requestGracefulQuit = vi.fn();
    const startFirefoxBackground = vi.fn();

    await expect(
      connectRealFirefox(
        { sessionName: "x-likes", profileDir: emptyProfile },
        undefined,
        {
          findRunningFirefoxPids: async () => [42424],
          findProfileOwnerPids: async () => [42424],
          requestGracefulQuit,
          startFirefoxBackground,
        },
      ),
    ).rejects.toThrow(/Firefox is running without WebDriver BiDi enabled[\s\S]*--relaunch/);

    // When a different profile is running (profileOwnerPids is empty), reports that target profile is not running
    await expect(
      connectRealFirefox(
        { sessionName: "x-likes", profileDir: emptyProfile },
        undefined,
        {
          findRunningFirefoxPids: async () => [42424],
          findProfileOwnerPids: async () => [],
          requestGracefulQuit,
          startFirefoxBackground,
        },
      ),
    ).rejects.toThrow(/Firefox is not running with --remote-debugging-port[\s\S]*--relaunch/);

    expect(requestGracefulQuit).not.toHaveBeenCalled();
    expect(startFirefoxBackground).not.toHaveBeenCalled();
  });

  it("requests native graceful quit, arms one-shot session restore, and restarts in background when --relaunch is set", async () => {
    const prof = await mkdtemp(join(tmpdir(), "bp-ff-relaunch-"));
    tempDirs.push(prof);
    await writeFile(join(prof, "sessionstore.jsonlz4"), "fake-lz4");

    const alivePids = new Set([51515]);
    const requestGracefulQuit = vi.fn(async (pid: number) => {
      alivePids.delete(pid);
    });
    let srv: Awaited<ReturnType<typeof startFakeBidiServer>> | undefined;
    const startFirefoxBackground = vi.fn(async (_app: string, port: number | null) => {
      if (port === null) return; // the normal (no remote port) restart on close
      srv = await startFakeBidiServer();
      fakeServers.push(srv);
      alivePids.add(99991); // the fake BiDi server reports moz:processID 99991
      await writeFile(join(prof, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: srv.port }));
    });
    const deps = {
      findRunningFirefoxPids: async () => [51515, 62626], // 62626 is an unrelated profile!
      findProfileOwnerPids: async () => [51515],
      requestGracefulQuit,
      isPidAlive: (pid: number) => alivePids.has(pid),
      startFirefoxBackground,
    };

    const session = await connectRealFirefox(
      { sessionName: "x-relaunch", profileDir: prof, relaunch: true, startupTimeoutMs: 5000 },
      undefined,
      deps,
    );

    // Only the target profile's owner (51515) was quit; unrelated 62626 was untouched!
    expect(requestGracefulQuit).toHaveBeenCalledTimes(1);
    expect(requestGracefulQuit).toHaveBeenCalledWith(51515);
    // One-shot session restoration was armed in prefs.js
    const prefsText = await readFile(join(prof, "prefs.js"), "utf8");
    expect(prefsText).toContain('user_pref("browser.sessionstore.resume_session_once", true);');
    expect(startFirefoxBackground).toHaveBeenCalledTimes(1);
    expect(session.sessionId).toBe("fake-bidi-session-1");
    expect(protectedRealFirefoxPids.has(99991)).toBe(true);

    // A second session attached to the relaunched Firefox keeps it in remote mode while it lives.
    const second = await connectRealFirefox({ sessionName: "x-second", wsUrl: session.wsUrl }, undefined, deps);
    await session.close();
    expect(requestGracefulQuit).toHaveBeenCalledTimes(1);

    // browserplex-7i1: the last session out quits the remote-mode Firefox and restarts it normally.
    await second.close();
    expect(requestGracefulQuit).toHaveBeenCalledTimes(2);
    expect(requestGracefulQuit).toHaveBeenLastCalledWith(99991);
    expect(startFirefoxBackground).toHaveBeenCalledTimes(2);
    expect(startFirefoxBackground).toHaveBeenLastCalledWith(expect.any(String), null, prof);
    expect((await readFile(join(prof, "prefs.js"), "utf8")).match(/resume_session_once/g)).toHaveLength(2);
  });

  it("restores normal Firefox when a relaunch never exposes BiDi, and reports a declined quit on destroy", async () => {
    const prof = await mkdtemp(join(tmpdir(), "bp-ff-relaunch-fail-"));
    tempDirs.push(prof);
    let owner = 51515;
    const alive = new Set([owner]);
    const requestGracefulQuit = vi.fn(async (pid: number) => {
      alive.delete(pid);
    });
    const startFirefoxBackground = vi.fn(async (_app: string, port: number | null) => {
      owner = port === null ? 70002 : 70001; // remote-mode start never opens BiDi
      alive.add(owner);
    });
    const deps = {
      findRunningFirefoxPids: async () => [...alive],
      findProfileOwnerPids: async () => (alive.has(owner) ? [owner] : []),
      requestGracefulQuit,
      isPidAlive: (pid: number) => alive.has(pid),
      startFirefoxBackground,
    };
    await expect(
      connectRealFirefox({ sessionName: "slow", profileDir: prof, relaunch: true, startupTimeoutMs: 800 }, undefined, deps),
    ).rejects.toThrow(/did not become reachable[\s\S]*bp quit that Firefox again and restarted it normally/);
    expect(requestGracefulQuit.mock.calls.map((c) => c[0])).toEqual([51515, 70001]);
    expect(startFirefoxBackground).toHaveBeenLastCalledWith(expect.any(String), null, prof);

  });

  it("restarts the user's Firefox normally when the remote-mode relaunch crashes before BiDi", async () => {
    const prof = await mkdtemp(join(tmpdir(), "bp-ff-relaunch-crash-"));
    tempDirs.push(prof);
    const alive = new Set([51515]);
    const startFirefoxBackground = vi.fn(async () => {}); // remote-mode start dies at once
    await expect(
      connectRealFirefox({ sessionName: "crash", profileDir: prof, relaunch: true, startupTimeoutMs: 500 }, undefined, {
        findRunningFirefoxPids: async () => [...alive],
        findProfileOwnerPids: async () => [...alive],
        requestGracefulQuit: async (pid: number) => void alive.delete(pid),
        isPidAlive: (pid: number) => alive.has(pid),
        startFirefoxBackground,
      }),
    ).rejects.toThrow(/restarted it normally/);
    expect(startFirefoxBackground).toHaveBeenLastCalledWith(expect.any(String), null, prof);
  });

  it("throws RealFirefoxRestoreError from close when the relaunched Firefox declines to quit", async () => {
    const prof = await mkdtemp(join(tmpdir(), "bp-ff-relaunch-stuck-"));
    tempDirs.push(prof);
    const alive = new Set([51515]);
    let srv: Awaited<ReturnType<typeof startFakeBidiServer>> | undefined;
    const session = await connectRealFirefox(
      { sessionName: "stuck", profileDir: prof, relaunch: true, startupTimeoutMs: 600 },
      undefined,
      {
        findRunningFirefoxPids: async () => [51515],
        findProfileOwnerPids: async () => (alive.has(51515) ? [51515] : []),
        requestGracefulQuit: async (pid: number) => {
          if (pid === 51515) alive.delete(pid); // the original quits; the remote-mode one (99991) refuses
        },
        isPidAlive: (pid: number) => alive.has(pid),
        startFirefoxBackground: async (_app: string, port: number | null) => {
          if (port === null) return;
          srv = await startFakeBidiServer();
          fakeServers.push(srv);
          alive.add(99991);
          await writeFile(join(prof, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: srv.port }));
        },
      },
    );
    await expect(session.close()).rejects.toThrow(RealFirefoxRestoreError);
  });

  it("never quits unrelated running profiles whose owner is known on --firefox-profile --relaunch and refuses ambiguous default --relaunch", async () => {
    const targetProf = await mkdtemp(join(tmpdir(), "bp-ff-unopened-prof-"));
    const rootDir = await mkdtemp(join(tmpdir(), "bp-ff-ambig-root-"));
    tempDirs.push(targetProf, rootDir);
    const personalProf = join(rootDir, "Profiles", "personal.default-release");
    await mkdir(personalProf, { recursive: true });
    await writeFile(
      join(rootDir, "profiles.ini"),
      ["[Profile0]", "Name=personal", "IsRelative=1", "Path=Profiles/personal.default-release", "Default=1"].join("\n"),
    );

    const requestGracefulQuit = vi.fn();
    let srv: Awaited<ReturnType<typeof startFakeBidiServer>> | undefined;
    const startFirefoxBackground = vi.fn(async () => {
      srv = await startFakeBidiServer();
      fakeServers.push(srv);
      await writeFile(join(targetProf, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: srv.port }));
    });

    // Target profile is NOT running, while personal Firefox (8800) IS proven to own personalProf:
    const s = await connectRealFirefox(
      { sessionName: "isolated", profileDir: targetProf, relaunch: true, startupTimeoutMs: 5000 },
      undefined,
      {
        firefoxProfilesRoot: rootDir,
        findRunningFirefoxPids: async () => [8800],
        findProfileOwnerPids: async (dir) => (dir === personalProf ? [8800] : []),
        requestGracefulQuit,
        startFirefoxBackground,
      },
    );
    expect(requestGracefulQuit).not.toHaveBeenCalled();
    await s.close();

    // When --firefox-profile is omitted and multiple Firefox instances are running, --relaunch refuses ambiguously:
    await expect(
      connectRealFirefox(
        { sessionName: "ambig", relaunch: true, startupTimeoutMs: 2000 },
        undefined,
        {
          firefoxProfilesRoot: rootDir,
          findRunningFirefoxPids: async () => [8800, 8801],
          findProfileOwnerPids: async () => [],
          requestGracefulQuit,
          startFirefoxBackground,
        },
      ),
    ).rejects.toThrow(/multiple Firefox instances are running/);
    expect(requestGracefulQuit).not.toHaveBeenCalled();
  });

  it("resolves absolute lsof without /usr/sbin on PATH and resolves Linux lsof candidates safely", async () => {
    const fakeDirs = await mkdtemp(join(tmpdir(), "bp-ff-lsof-dirs-"));
    tempDirs.push(fakeDirs);
    const fakeUsrBin = join(fakeDirs, "usr-bin");
    const fakePathBin = join(fakeDirs, "custom-bin");
    await mkdir(fakeUsrBin, { recursive: true });
    await mkdir(fakePathBin, { recursive: true });

    await expect(
      resolveLsofBinary({ platform: "linux", searchDirs: [fakeUsrBin], pathEnv: ".:relative/bin" }),
    ).rejects.toThrow(/'lsof' executable not found/);

    const pathLsof = join(fakePathBin, "lsof");
    await writeFile(pathLsof, "#!/bin/sh\nexit 0\n");
    await chmod(pathLsof, 0o755);
    expect(
      await resolveLsofBinary({ platform: "linux", searchDirs: [fakeUsrBin], pathEnv: `.:${fakePathBin}` }),
    ).toBe(pathLsof);

    const usrBinLsof = join(fakeUsrBin, "lsof");
    await writeFile(usrBinLsof, "#!/bin/sh\nexit 0\n");
    await chmod(usrBinLsof, 0o755);
    expect(
      await resolveLsofBinary({ platform: "linux", searchDirs: [fakeUsrBin], pathEnv: fakePathBin }),
    ).toBe(usrBinLsof);

    // Prove real defaultFindProfileOwnerPids finds a locked .parentlock even when /usr/sbin is missing from PATH:
    const lockedProf = await mkdtemp(join(tmpdir(), "bp-ff-parentlock-"));
    tempDirs.push(lockedProf);
    const lockFile = join(lockedProf, ".parentlock");
    await writeFile(lockFile, "");

    const holder = spawn(
      process.execPath,
      [
        "-e",
        "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r+'); process.stdout.write('READY\\n'); setInterval(() => {}, 1000); void fd;",
        lockFile,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    spawnedPidsToClean.push(holder.pid!);
    await new Promise<void>((resolve, reject) => {
      holder.once("error", reject);
      holder.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("READY")) resolve();
      });
    });

    const savedPath = process.env.PATH;
    try {
      process.env.PATH = "/usr/bin:/bin";
      const owners = await defaultFindProfileOwnerPids(lockedProf, [holder.pid!, 999999]);
      expect(owners).toEqual([holder.pid!]);

      const unheldOwners = await defaultFindProfileOwnerPids(lockedProf, [process.pid]);
      expect(unheldOwners).toEqual([]);
    } finally {
      process.env.PATH = savedPath;
      holder.kill("SIGTERM");
    }
  });

  it("fails closed without quitting, launching, or touching prefs.js when lsof is missing or errors (with and without --firefox-profile)", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "bp-ff-failclosed-lsof-"));
    const binDir = await mkdtemp(join(tmpdir(), "bp-ff-bad-lsof-"));
    tempDirs.push(rootDir, binDir);

    const prof = join(rootDir, "Profiles", "aaaa.default-release");
    await mkdir(prof, { recursive: true });
    await writeFile(
      join(rootDir, "profiles.ini"),
      ["[Profile0]", "Name=default-release", "IsRelative=1", "Path=Profiles/aaaa.default-release", "Default=1"].join("\n"),
    );
    await writeFile(join(prof, ".parentlock"), "");
    await writeFile(join(prof, "sessionstore.jsonlz4"), "live-session-data");
    const initialPrefs = 'user_pref("browser.startup.page", 1);\n';
    await writeFile(join(prof, "prefs.js"), initialPrefs, "utf8");

    const missingLsof = join(binDir, "missing-lsof");
    const errorExit2Lsof = join(binDir, "error-exit2-lsof");
    await writeFile(errorExit2Lsof, "#!/bin/sh\nexit 2\n");
    await chmod(errorExit2Lsof, 0o755);

    const errorStderrLsof = join(binDir, "error-stderr-lsof");
    await writeFile(errorStderrLsof, "#!/bin/sh\necho 'lsof: fatal error' >&2\nexit 1\n");
    await chmod(errorStderrLsof, 0o755);

    const requestGracefulQuit = vi.fn();
    const startFirefoxBackground = vi.fn();

    for (const badLsof of [missingLsof, errorExit2Lsof, errorStderrLsof]) {
      // With --firefox-profile:
      await expect(
        connectRealFirefox(
          { sessionName: "fc-prof", profileDir: prof, relaunch: true, startupTimeoutMs: 2000 },
          undefined,
          {
            firefoxProfilesRoot: rootDir,
            lsofBin: badLsof,
            findRunningFirefoxPids: async () => [8800],
            requestGracefulQuit,
            startFirefoxBackground,
          },
        ),
      ).rejects.toThrow(/Refusing --relaunch[\s\S]*failed to verify (Firefox )?profile lock owner/);

      // Without --firefox-profile:
      await expect(
        connectRealFirefox(
          { sessionName: "fc-auto", relaunch: true, startupTimeoutMs: 2000 },
          undefined,
          {
            firefoxProfilesRoot: rootDir,
            lsofBin: badLsof,
            findRunningFirefoxPids: async () => [8800],
            requestGracefulQuit,
            startFirefoxBackground,
          },
        ),
      ).rejects.toThrow(/Refusing --relaunch[\s\S]*failed to verify (Firefox )?profile lock owner/);
    }

    expect(requestGracefulQuit).not.toHaveBeenCalled();
    expect(startFirefoxBackground).not.toHaveBeenCalled();
    expect(await readFile(join(prof, "prefs.js"), "utf8")).toBe(initialPrefs);
  });

  it("fails closed without quitting, launching, or touching prefs.js when Firefox is running with an unknown owner (with and without --firefox-profile)", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "bp-ff-unknown-owner-"));
    tempDirs.push(rootDir);

    const prof = join(rootDir, "Profiles", "aaaa.default-release");
    const otherProf = join(rootDir, "Profiles", "bbbb.secondary");
    await mkdir(prof, { recursive: true });
    await mkdir(otherProf, { recursive: true });
    await writeFile(
      join(rootDir, "profiles.ini"),
      [
        "[Profile0]",
        "Name=default-release",
        "IsRelative=1",
        "Path=Profiles/aaaa.default-release",
        "Default=1",
        "",
        "[Profile1]",
        "Name=secondary",
        "IsRelative=1",
        "Path=Profiles/bbbb.secondary",
      ].join("\n"),
    );
    await writeFile(join(prof, ".parentlock"), "");
    await writeFile(join(prof, "sessionstore.jsonlz4"), "live-session-data");
    const initialPrefs = 'user_pref("browser.startup.page", 1);\n';
    await writeFile(join(prof, "prefs.js"), initialPrefs, "utf8");

    const requestGracefulQuit = vi.fn();
    const startFirefoxBackground = vi.fn();

    // 1. With --firefox-profile while Firefox (8800) is running with an unknown profile owner:
    await expect(
      connectRealFirefox(
        { sessionName: "unknown-with-prof", profileDir: prof, relaunch: true, startupTimeoutMs: 2000 },
        undefined,
        {
          firefoxProfilesRoot: rootDir,
          findRunningFirefoxPids: async () => [8800],
          findProfileOwnerPids: async () => [],
          requestGracefulQuit,
          startFirefoxBackground,
        },
      ),
    ).rejects.toThrow(/Refusing --relaunch for profile[\s\S]*unknown profile owner/);

    // Also refuses if one Firefox PID owns otherProf (8801) while a second Firefox PID (8800) still has an unknown owner:
    await expect(
      connectRealFirefox(
        { sessionName: "unknown-partial-prof", profileDir: prof, relaunch: true, startupTimeoutMs: 2000 },
        undefined,
        {
          firefoxProfilesRoot: rootDir,
          findRunningFirefoxPids: async () => [8800, 8801],
          findProfileOwnerPids: async (dir) => (dir === otherProf ? [8801] : []),
          requestGracefulQuit,
          startFirefoxBackground,
        },
      ),
    ).rejects.toThrow(/Refusing --relaunch for profile[\s\S]*pids: 8800[\s\S]*unknown profile owner/);

    // 2. Without --firefox-profile while Firefox (8800) is running with an unknown profile owner:
    await expect(
      connectRealFirefox(
        { sessionName: "unknown-no-prof", relaunch: true, startupTimeoutMs: 2000 },
        undefined,
        {
          firefoxProfilesRoot: rootDir,
          findRunningFirefoxPids: async () => [8800],
          findProfileOwnerPids: async () => [],
          requestGracefulQuit,
          startFirefoxBackground,
        },
      ),
    ).rejects.toThrow(/Refusing --relaunch because running Firefox \(pid 8800\) could not be uniquely matched[\s\S]*unknown/);

    // 3. Process inspection error also fails closed without touching prefs.js:
    await expect(
      connectRealFirefox(
        { sessionName: "ps-error", profileDir: prof, relaunch: true, startupTimeoutMs: 2000 },
        undefined,
        {
          firefoxProfilesRoot: rootDir,
          findRunningFirefoxPids: async () => {
            throw new Error("ps spawn failed");
          },
          requestGracefulQuit,
          startFirefoxBackground,
        },
      ),
    ).rejects.toThrow(/Refusing --relaunch: failed to inspect running Firefox processes/);

    expect(requestGracefulQuit).not.toHaveBeenCalled();
    expect(startFirefoxBackground).not.toHaveBeenCalled();
    expect(await readFile(join(prof, "prefs.js"), "utf8")).toBe(initialPrefs);
  });

  it("fails closed when a non-matching Firefox binary holds the profile lock (.parentlock or Linux lock symlink), with and without --firefox-profile", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "bp-ff-nonmatching-owner-"));
    tempDirs.push(rootDir);

    const prof = join(rootDir, "Profiles", "aaaa.default-release");
    await mkdir(prof, { recursive: true });
    await writeFile(
      join(rootDir, "profiles.ini"),
      ["[Profile0]", "Name=default-release", "IsRelative=1", "Path=Profiles/aaaa.default-release", "Default=1"].join("\n"),
    );
    const lockFile = join(prof, ".parentlock");
    await writeFile(lockFile, "");
    await writeFile(join(prof, "sessionstore.jsonlz4"), "live-nightly-session");
    const initialPrefs = 'user_pref("browser.startup.page", 1);\n';
    await writeFile(join(prof, "prefs.js"), initialPrefs, "utf8");
    const staleEndpoint = JSON.stringify({ ws_host: "127.0.0.1", ws_port: 1 });
    await writeFile(join(prof, "WebDriverBiDiServer.json"), staleEndpoint, "utf8");

    // Simulate Firefox Nightly / Developer Edition holding .parentlock while configured --firefox-app finds []
    const holder = spawn(
      process.execPath,
      [
        "-e",
        "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r+'); process.stdout.write('READY\\n'); setInterval(() => {}, 1000); void fd;",
        lockFile,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    spawnedPidsToClean.push(holder.pid!);
    await new Promise<void>((resolve, reject) => {
      holder.once("error", reject);
      holder.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("READY")) resolve();
      });
    });

    const requestGracefulQuit = vi.fn();
    const startFirefoxBackground = vi.fn();

    try {
      // 1. Explicit --firefox-profile when configured Firefox PID discovery returns []
      await expect(
        connectRealFirefox(
          { sessionName: "nightly-prof", profileDir: prof, relaunch: true, startupTimeoutMs: 2000 },
          undefined,
          {
            firefoxProfilesRoot: rootDir,
            findRunningFirefoxPids: async () => [],
            requestGracefulQuit,
            startFirefoxBackground,
          },
        ),
      ).rejects.toThrow(new RegExp(`Refusing --relaunch for profile[\\s\\S]*\\b${holder.pid}\\b[\\s\\S]*not matching`));

      // 2. Auto-detect (without --firefox-profile) when configured Firefox PID discovery returns []
      await expect(
        connectRealFirefox(
          { sessionName: "nightly-auto", relaunch: true, startupTimeoutMs: 2000 },
          undefined,
          {
            firefoxProfilesRoot: rootDir,
            findRunningFirefoxPids: async () => [],
            requestGracefulQuit,
            startFirefoxBackground,
          },
        ),
      ).rejects.toThrow(new RegExp(`Refusing --relaunch: profile[\\s\\S]*\\b${holder.pid}\\b[\\s\\S]*not matching`));

      // 3. Linux `lock` symlink (`127.0.1.1:+<pid>`) when .parentlock is absent and configured PID list is []
      const linuxRoot = await mkdtemp(join(tmpdir(), "bp-ff-linux-lock-"));
      tempDirs.push(linuxRoot);
      const linuxProf = join(linuxRoot, "Profiles", "cccc.linux-default");
      await mkdir(linuxProf, { recursive: true });
      await writeFile(
        join(linuxRoot, "profiles.ini"),
        ["[Profile0]", "Name=linux", "IsRelative=1", "Path=Profiles/cccc.linux-default", "Default=1"].join("\n"),
      );
      await symlink(`127.0.1.1:+${holder.pid}`, join(linuxProf, "lock"));
      await writeFile(join(linuxProf, "sessionstore.jsonlz4"), "linux-session");
      await writeFile(join(linuxProf, "prefs.js"), initialPrefs, "utf8");

      await expect(
        connectRealFirefox(
          { sessionName: "linux-prof", profileDir: linuxProf, relaunch: true, startupTimeoutMs: 2000 },
          undefined,
          {
            firefoxProfilesRoot: linuxRoot,
            findRunningFirefoxPids: async () => [],
            requestGracefulQuit,
            startFirefoxBackground,
          },
        ),
      ).rejects.toThrow(new RegExp(`Refusing --relaunch for profile[\\s\\S]*\\b${holder.pid}\\b[\\s\\S]*not matching`));

      await expect(
        connectRealFirefox(
          { sessionName: "linux-auto", relaunch: true, startupTimeoutMs: 2000 },
          undefined,
          {
            firefoxProfilesRoot: linuxRoot,
            findRunningFirefoxPids: async () => [],
            requestGracefulQuit,
            startFirefoxBackground,
          },
        ),
      ).rejects.toThrow(new RegExp(`Refusing --relaunch: profile[\\s\\S]*\\b${holder.pid}\\b[\\s\\S]*not matching`));

      expect(await readFile(join(linuxProf, "prefs.js"), "utf8")).toBe(initialPrefs);
    } finally {
      holder.kill("SIGTERM");
    }

    expect(requestGracefulQuit).not.toHaveBeenCalled();
    expect(startFirefoxBackground).not.toHaveBeenCalled();
    expect(await readFile(join(prof, "prefs.js"), "utf8")).toBe(initialPrefs);
    expect(await readFile(join(prof, "WebDriverBiDiServer.json"), "utf8")).toBe(staleEndpoint);
  });

  it("pins new-tab navigation to newCtx even if a concurrent tabs switch mutates activeContext", async () => {
    const srv = await startFakeBidiServer({
      initialTabs: [{ context: "jv-tab-1", url: "https://mail.google.com/" }],
      delaySubscribeContext: "bp-tab-2",
    });
    fakeServers.push(srv);

    await actions.sessionCreate({ name: "rf-switch-race", type: "real-firefox", wsUrl: srv.wsUrl });

    // Start creating a new tab with URL while pausing on its session.subscribe step
    const newTabPromise = actions.browserTabs({
      session: "rf-switch-race",
      action: "new",
      url: "https://x.com/jv/likes",
    });
    await srv.delayedSubscribeArrived;

    // Concurrently switch activeContext to index 0 (jv-tab-1) before newTabPromise reaches navigate!
    await actions.browserTabs({ session: "rf-switch-race", action: "switch", index: 0 });
    srv.releaseDelayedSubscribe();
    await newTabPromise;

    // Navigation MUST have targeted bp-tab-2, leaving jv-tab-1 at https://mail.google.com/!
    const navCmd = srv.recorded.find((c) => c.method === "browsingContext.navigate");
    expect(navCmd?.params.context).toBe("bp-tab-2");
    expect(srv.tabs.find((t) => t.context === "jv-tab-1")?.url).toBe("https://mail.google.com/");
    expect(srv.tabs.find((t) => t.context === "bp-tab-2")?.url).toBe("https://x.com/jv/likes");
  });

  it("re-launches the exact inferred non-default profile on ephemeral port 0 and constrains discovery to it", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "bp-ff-inferred-root-"));
    tempDirs.push(rootDir);
    const profA = join(rootDir, "Profiles", "aaaa.default-release");
    const profB = join(rootDir, "Profiles", "bbbb.work-custom");
    await mkdir(profA, { recursive: true });
    await mkdir(profB, { recursive: true });
    await writeFile(
      join(rootDir, "profiles.ini"),
      [
        "[Install1111]",
        "Default=Profiles/aaaa.default-release",
        "Locked=1",
        "",
        "[Profile0]",
        "Name=default-release",
        "IsRelative=1",
        "Path=Profiles/aaaa.default-release",
        "Default=1",
        "",
        "[Profile1]",
        "Name=work-custom",
        "IsRelative=1",
        "Path=Profiles/bbbb.work-custom",
      ].join("\n"),
    );
    expect(resolveDefaultProfileFromIni(await readFile(join(rootDir, "profiles.ini"), "utf8"), rootDir)).toBe(profA);
    await writeFile(join(profB, "sessionstore.jsonlz4"), "saved-b");

    // Put a decoy server on profA that only appears AFTER relaunch starts, ensuring discovery is
    // strictly constrained to profB (the profile that was actually running before --relaunch)!
    let srvA: Awaited<ReturnType<typeof startFakeBidiServer>> | undefined;
    let srvB: Awaited<ReturnType<typeof startFakeBidiServer>> | undefined;
    let alive = true;
    const requestGracefulQuit = vi.fn(async () => {
      alive = false;
    });
    const startFirefoxBackground = vi.fn(async (_app: string, port: number | null, launchedProf?: string) => {
      if (port === null) return; // normal restart when the session closes (browserplex-7i1)
      expect(port).toBe(0);
      expect(launchedProf).toBe(profB);
      srvA = await startFakeBidiServer({ initialTabs: [{ context: "wrong-a", url: "https://wrong.example/" }] });
      srvB = await startFakeBidiServer({ initialTabs: [{ context: "right-b", url: "https://right.example/" }] });
      fakeServers.push(srvA, srvB);
      await writeFile(join(profB, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: srvB.port }));
      await writeFile(join(profA, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: srvA.port }));
      const future = new Date(Date.now() + 10_000);
      await utimes(join(profA, "WebDriverBiDiServer.json"), future, future);
    });

    const s = await connectRealFirefox(
      { sessionName: "inferred-b", relaunch: true, startupTimeoutMs: 5000 },
      undefined,
      {
        firefoxProfilesRoot: rootDir,
        findRunningFirefoxPids: async () => [7702],
        findProfileOwnerPids: async (dir) => (dir === profB ? [7702] : []),
        requestGracefulQuit,
        isPidAlive: () => alive,
        startFirefoxBackground,
      },
    );

    expect(startFirefoxBackground).toHaveBeenCalledWith("/Applications/Firefox.app", 0, profB);
    expect(await readFile(join(profB, "prefs.js"), "utf8")).toContain(
      'user_pref("browser.sessionstore.resume_session_once", true);',
    );
    expect(s.wsUrl).toBe(srvB!.wsUrl);
    await s.close();
  });

  it("passes -n to macOS open when launching an explicit profile directory", async () => {
    if (process.platform !== "darwin") return;
    const binDir = await mkdtemp(join(tmpdir(), "bp-ff-open-"));
    const profDir = await mkdtemp(join(tmpdir(), "bp-ff-open-prof-"));
    tempDirs.push(binDir, profDir);
    const argsOut = join(binDir, "open-args.json");
    const fakeOpen = join(binDir, "fake-open");
    await writeFile(
      fakeOpen,
      `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));\n`,
    );
    await chmod(fakeOpen, 0o755);

    await defaultStartFirefoxBackground("/Applications/Firefox.app", 0, profDir, [], fakeOpen);
    const withProfileArgs = JSON.parse(await readFile(argsOut, "utf8")) as string[];
    expect(withProfileArgs).toEqual([
      "-g",
      "-n",
      "-a",
      "/Applications/Firefox.app",
      "--args",
      "--remote-debugging-port",
      "0",
      "-profile",
      profDir,
      "-no-remote",
    ]);

    await defaultStartFirefoxBackground("/Applications/Firefox.app", 9222, undefined, [], fakeOpen);
    const defaultArgs = JSON.parse(await readFile(argsOut, "utf8")) as string[];
    expect(defaultArgs).toEqual([
      "-g",
      "-a",
      "/Applications/Firefox.app",
      "--args",
      "--remote-debugging-port",
      "9222",
    ]);
  });

  it("pins fillForm to a single tab context even if a concurrent tabs switch mutates activeContext mid-fill", async () => {
    let switchedDuringFirstField = false;
    let triggerSwitch: (() => Promise<void>) | undefined;
    const srv = await startFakeBidiServer({
      initialTabs: [{ context: "jv-tab-1", url: "https://mail.google.com/" }],
      onCommand(cmd) {
        // Right when field 1's keyboard input arrives, trigger a concurrent switch to jv-tab-1
        if (
          cmd.method === "input.performActions" &&
          !switchedDuringFirstField &&
          Array.isArray(cmd.params.actions) &&
          (cmd.params.actions[0] as { type?: string } | undefined)?.type === "key"
        ) {
          switchedDuringFirstField = true;
          void triggerSwitch?.();
        }
        return undefined;
      },
    });
    fakeServers.push(srv);

    await actions.sessionCreate({ name: "rf-fill-race", type: "real-firefox", wsUrl: srv.wsUrl });
    triggerSwitch = async () => {
      await actions.browserTabs({ session: "rf-fill-race", action: "switch", index: 0 });
    };

    await actions.browserFillForm({
      session: "rf-fill-race",
      fields: [
        { selector: "#field-1", value: "alpha" },
        { selector: "#field-2", value: "beta" },
      ],
    });

    const inputContexts = srv.recorded
      .filter((c) => c.method === "input.performActions")
      .map((c) => c.params.context);
    expect(inputContexts.length).toBeGreaterThanOrEqual(4);
    expect(new Set(inputContexts)).toEqual(new Set(["bp-tab-1"]));
  });

  it("redacts query strings, fragments, and credentials in real-firefox session and tab listings", async () => {
    const srv = await startFakeBidiServer({
      initialTabs: [{ context: "jv-oauth-tab", url: "https://example.com/oauth/cb?code=LIVE_SECRET&state=XYZ#frag" }],
    });
    fakeServers.push(srv);

    await actions.sessionCreate({ name: "rf-redact", type: "real-firefox", wsUrl: srv.wsUrl });
    await actions.browserNavigate({
      session: "rf-redact",
      url: "https://x.com/jv/likes?token=PRIVATE_TOK#top",
    });

    expect(sessionManager.list()[0]?.url).toBe("https://x.com/jv/likes");
    const sessList = await actions.sessionList();
    expect(sessList.text).toContain("https://x.com/jv/likes");
    expect(sessList.text).not.toContain("PRIVATE_TOK");
    expect(sessList.text).not.toContain("#top");

    const tabsList = await actions.browserTabs({ session: "rf-redact", action: "list" });
    expect(tabsList.text).toContain("0: https://example.com/oauth/cb");
    expect(tabsList.text).toContain("1: https://x.com/jv/likes [active] (bp)");
    expect(tabsList.text).not.toContain("LIVE_SECRET");
    expect(tabsList.text).not.toContain("PRIVATE_TOK");
    expect(JSON.stringify(tabsList.data)).not.toContain("LIVE_SECRET");
    expect(JSON.stringify(tabsList.data)).not.toContain("PRIVATE_TOK");

    // Refusing to close a user-owned tab must also redact its URL
    await expect(actions.browserTabs({ session: "rf-redact", action: "close", index: 0 })).rejects.toThrow(
      /https:\/\/example\.com\/oauth\/cb\): tab was not opened by this bp session/,
    );
    await expect(actions.browserTabs({ session: "rf-redact", action: "close", index: 0 })).rejects.not.toThrow(
      /LIVE_SECRET/,
    );

    const switched = await actions.browserTabs({ session: "rf-redact", action: "switch", index: 0 });
    expect(switched.text).toBe("Switched to tab 0: https://example.com/oauth/cb");
    expect(switched.text).not.toContain("LIVE_SECRET");
  });

  it("double-forks binary launches so relaunched Firefox is never owned or reaped by the daemon reaper", async () => {
    const binDir = await mkdtemp(join(tmpdir(), "bp-ff-bin-"));
    tempDirs.push(binDir);
    const pidFile = join(binDir, "launched.pid");
    const fakeFirefoxBin = join(binDir, "fake-firefox");
    await writeFile(
      fakeFirefoxBin,
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 60\n`,
    );
    await chmod(fakeFirefoxBin, 0o755);

    await defaultStartFirefoxBackground(fakeFirefoxBin, 9222);

    let launchedPid = 0;
    for (let i = 0; i < 40; i++) {
      try {
        launchedPid = Number((await readFile(pidFile, "utf8")).trim());
        if (launchedPid > 0) break;
      } catch {
        // Wait for script to write pid
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(launchedPid).toBeGreaterThan(0);
    spawnedPidsToClean.push(launchedPid);

    // Simulate a periodic reaper pass while session is open AND after session destruction
    const procs = await listProcesses();
    const launchedProc = procs.find((p) => p.pid === launchedPid);
    expect(launchedProc).toBeDefined();
    expect(launchedProc!.ppid).not.toBe(process.pid);

    const ledgerDuring = updateLedger([], procs, process.pid, new Date(), protectedRealFirefoxPids);
    expect(ledgerDuring.map((e) => e.pid)).not.toContain(launchedPid);
    const orphansAfterDestroy = findOrphans(ledgerDuring, procs, process.pid, false, protectedRealFirefoxPids);
    expect(orphansAfterDestroy.map((p) => p.pid)).not.toContain(launchedPid);
  });

  it("drains concurrent in-flight browsingContext.create during close() so no bp tab escapes cleanup", async () => {
    const srv = await startFakeBidiServer({
      initialTabs: [{ context: "jv-tab-1", url: "https://x.com/home" }],
      delayCreateTabNumber: 2,
    });
    fakeServers.push(srv);

    await actions.sessionCreate({ name: "rf-race", type: "real-firefox", wsUrl: srv.wsUrl });

    // Start creating a second tab whose browsingContext.create reply is held by the server
    const newTabPromise = actions.browserTabs({ session: "rf-race", action: "new", url: "https://x.com/likes" });
    await srv.delayedCreateArrived;

    // Destroy the session while browsingContext.create for bp-tab-2 is still in flight
    const destroyPromise = actions.sessionDestroy({ name: "rf-race" });
    await new Promise((r) => setTimeout(r, 30));
    srv.releaseDelayedCreate();

    await expect(newTabPromise).rejects.toThrow(/closing|closed/i);
    await destroyPromise;

    // Both bp-tab-1 and bp-tab-2 were closed; only jv-tab-1 remains, and session.end came AFTER both closes!
    expect(srv.tabs.map((t) => t.context)).toEqual(["jv-tab-1"]);
    const closeIndices = srv.recorded
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => c.method === "browsingContext.close");
    const endIdx = srv.recorded.findIndex((c) => c.method === "session.end");
    expect(closeIndices.map(({ c }) => c.params.context)).toEqual(["bp-tab-1", "bp-tab-2"]);
    expect(endIdx).toBeGreaterThan(closeIndices[1].idx);
  });

  it("maps bp actions onto BiDi purely via input.performActions, isolates tab ownership, and forbids storage save/load", async () => {
    const srv = await startFakeBidiServer({
      initialTabs: [
        { context: "jv-tab-mail", url: "https://mail.google.com/" },
        { context: "jv-tab-x", url: "https://x.com/home" },
      ],
    });
    fakeServers.push(srv);

    const createRes = await actions.sessionCreate({
      name: "rf",
      type: "real-firefox",
      wsUrl: srv.wsUrl,
    });
    expect(createRes.text).toContain("Created real-firefox session 'rf'");

    const createCmd = srv.recorded.find((c) => c.method === "browsingContext.create");
    expect(createCmd?.params).toEqual({ type: "tab", background: true });
    expect(srv.recorded.some((c) => c.method === "browsingContext.activate")).toBe(false);

    await actions.browserNavigate({ session: "rf", url: "https://x.com/jv/likes" });
    const snap = await actions.browserSnapshot({ session: "rf" });
    expect(snap.text).toContain("[ref=e2]");
    expect(snap.text).toContain("[ref=e3]");

    const txt = await actions.browserText({ session: "rf" });
    expect(txt.text).toBe("Visible page body text");

    await actions.browserClick({ session: "rf", selector: "@e2" });
    await actions.browserType({ session: "rf", selector: "@e3", text: "bidi-query", submit: true });
    await actions.browserPressKey({ session: "rf", key: "Shift+Tab" });
    const scrollRes = await actions.browserScroll({ session: "rf", direction: "down", amount: 450 });
    expect(scrollRes.text).toContain("Scrolled (0, 450) to (0, 450)");

    // Confirm scroll never invokes JS window.scrollBy / element.scrollBy
    const callFnScripts = srv.recorded
      .filter((c) => c.method === "script.callFunction")
      .map((c) => String(c.params.functionDeclaration));
    expect(callFnScripts.some((s) => s.includes("scrollBy"))).toBe(false);
    expect(callFnScripts.some((s) => s.includes(".select()"))).toBe(false);

    const evalRes = await actions.browserEvaluate({ session: "rf", script: "state()" });
    expect(evalRes.data).toEqual({
      clicked: 2,
      typed: "bidi-query",
      scrollY: 450,
    });

    const shot = await actions.browserTakeScreenshot({ session: "rf", fullPage: true });
    expect(shot.image?.mimeType).toBe("image/png");
    expect(shot.image?.base64.length).toBeGreaterThan(20);
    const shotCmd = srv.recorded.find((c) => c.method === "browsingContext.captureScreenshot");
    expect(shotCmd?.params.origin).toBe("document");

    const bpCtx = String(srv.tabs.find((t) => t.context.startsWith("bp-tab-"))?.context ?? "");
    srv.broadcast({
      type: "event",
      method: "log.entryAdded",
      params: { source: { context: "jv-tab-mail" }, method: "log", text: "secret-user-tab-log", timestamp: 1 },
    });
    srv.broadcast({
      type: "event",
      method: "log.entryAdded",
      params: { source: { context: bpCtx }, method: "info", text: "bp-owned-tab-log", timestamp: 2 },
    });
    await new Promise((r) => setTimeout(r, 30));
    const logs = await actions.browserConsoleMessages({ session: "rf" });
    expect(logs.text).toContain("bp-owned-tab-log");
    expect(logs.text).not.toContain("secret-user-tab-log");

    const tabList = await actions.browserTabs({ session: "rf", action: "list" });
    expect(tabList.text).toContain("https://mail.google.com/");
    await expect(actions.browserTabs({ session: "rf", action: "close", index: 0 })).rejects.toThrow(
      /Refusing to close tab 0/,
    );
    await actions.browserTabs({ session: "rf", action: "new", url: "https://x.com/explore" });
    expect(srv.tabs).toHaveLength(4);

    const backRes = await actions.browserNavigateBack({ session: "rf" });
    expect(backRes.text).toContain("http://127.0.0.1:8080/prev");

    await expect(actions.storageSave({ session: "rf", domain: "x.com" })).rejects.toThrow(
      /storage_save is not supported for real-firefox/,
    );
    await expect(actions.storageLoad({ name: "rf2", domain: "x.com", type: "real-firefox" })).rejects.toThrow(
      /storage_load is not supported for real-firefox/,
    );

    await expect(actions.browserResize({ session: "rf", width: 800, height: 600 })).rejects.toThrow(
      /browser_resize is not supported for real-firefox sessions/,
    );
    await expect(actions.browserEmulateMedia({ session: "rf", colorScheme: "dark" })).rejects.toThrow(
      /browser_emulate_media is not supported for real-firefox sessions/,
    );
    await expect(actions.browserDrag({ session: "rf", sourceSelector: "#a", targetSelector: "#b" })).rejects.toThrow(
      /browser_drag is not supported for real-firefox sessions/,
    );
    await expect(actions.browserSelectOption({ session: "rf", selector: "select", value: "1" })).rejects.toThrow(
      /browser_select_option is not supported for real-firefox sessions/,
    );
    const uploadAt = srv.recorded.length;
    const uploaded = await actions.browserFileUpload({ session: "rf", selector: "#f", files: ["/tmp/a"] });
    expect(uploaded.text).toBe("Uploaded 1 file(s) to '#f'");
    const uploadCmds = srv.recorded.slice(uploadAt);
    expect(uploadCmds.map((c) => c.method)).toEqual(["script.callFunction", "input.setFiles"]);
    expect(uploadCmds[1].params).toMatchObject({
      element: { sharedId: UPLOAD_SHARED_ID },
      files: [resolve("/tmp/a")],
    });
    await expect(actions.browserHandleDialog({ session: "rf", action: "accept" })).rejects.toThrow(
      /browser_handle_dialog is not supported for real-firefox sessions/,
    );
    await expect(actions.browserDownloads({ session: "rf" })).rejects.toThrow(
      /browser_downloads is not supported for real-firefox sessions/,
    );
    await expect(actions.browserClick({ session: "rf", selector: "#btn", frame: "iframe#x" })).rejects.toThrow(
      /iframe --frame scoping is not supported for real-firefox/,
    );

    await actions.sessionDestroy({ name: "rf" });
    expect(srv.tabs.map((t) => t.context)).toEqual(["jv-tab-mail", "jv-tab-x"]);
    expect(srv.recorded.some((c) => c.method === "session.end")).toBe(true);
  });

  it("raises a clear error when BiDi wheel input is ignored on an inactive background tab without calling scrollBy", async () => {
    const srv = await startFakeBidiServer({ docHidden: true });
    fakeServers.push(srv);

    await actions.sessionCreate({ name: "rf-bg", type: "real-firefox", wsUrl: srv.wsUrl });
    await expect(actions.browserScroll({ session: "rf-bg", direction: "down", amount: 500 })).rejects.toThrow(
      /Firefox tab is in the background[\s\S]*window\.scrollBy/,
    );
  });

  it("deserializes BiDi RemoteValues and builds key chords cleanly", () => {
    expect(deserializeBidiValue({ type: "undefined" })).toBeUndefined();
    expect(deserializeBidiValue({ type: "null" })).toBeNull();
    expect(deserializeBidiValue({ type: "number", value: "-0" })).toBe(0);
    expect(deserializeBidiValue({ type: "number", value: "NaN" })).toBeNull();
    expect(deserializeBidiValue({ type: "bigint", value: "42" })).toBe("42n");
    expect(
      deserializeBidiValue({
        type: "object",
        value: [
          ["ok", { type: "boolean", value: true }],
          ["items", { type: "array", value: [{ type: "string", value: "a" }] }],
        ],
      }),
    ).toEqual({ ok: true, items: ["a"] });

    expect(buildKeyChordActions("Shift+Tab")).toEqual([
      { type: "keyDown", value: "\uE008" },
      { type: "keyDown", value: "\uE004" },
      { type: "keyUp", value: "\uE004" },
      { type: "keyUp", value: "\uE008" },
    ]);
  });

  function bpContext(tabs: Array<{ context: string }>): string {
    const ctx = tabs.find((t) => t.context.startsWith("bp-tab-"))?.context;
    if (!ctx) throw new Error("bp tab was not created");
    return ctx;
  }

  it("sets files on a hidden input via input.setFiles using the shared node and absolute paths", async () => {
    const srv = await startFakeBidiServer({
      initialTabs: [{ context: "jv-tab-1", url: "https://x.com/home" }],
    });
    fakeServers.push(srv);
    await actions.sessionCreate({ name: "rf-upload", type: "real-firefox", wsUrl: srv.wsUrl });
    const rf = requireRealFirefox("rf-upload");
    const bpCtx = bpContext(srv.tabs);
    const files = ["rel/notes.txt", "/tmp/bp-already-abs.txt", "~/not-expanded.txt"];

    const start = srv.recorded.length;
    await rf.upload("input[type=file]", files, {});
    const during = srv.recorded.slice(start);

    expect(during.map((c) => c.method)).toEqual(["script.callFunction", "input.setFiles"]);
    const probe = during[0];
    expect(probe.params.target).toEqual({ context: bpCtx });
    expect(probe.params.awaitPromise).toBe(true);
    expect(probe.params.resultOwnership).toBe("none");
    expect(JSON.stringify(probe.params.arguments)).toContain("input[type=file]");
    expect(JSON.stringify(probe.params.arguments)).toContain('"css"');
    const fn = String(probe.params.functionDeclaration);
    expect(fn).toContain(UPLOAD_NODE_RETURN);
    expect(fn).not.toContain(".click(");
    expect(fn).not.toContain("DataTransfer");
    expect(fn).not.toContain("scrollIntoView");
    expect(hiddenFileInputFromProbe(fn)).toMatchObject({ marker: "hidden-file" });
    expect(during[1].params).toEqual({
      context: bpCtx,
      element: { sharedId: UPLOAD_SHARED_ID },
      files: files.map((file) => resolve(file)),
    });
    expect(during[1].params.context).not.toBe("jv-tab-1");
  });

  it("resolves a same-context snapshot ref and rejects a stale ref before any file command", async () => {
    const srv = await startFakeBidiServer({
      initialTabs: [{ context: "jv-tab-1", url: "https://x.com/home" }],
    });
    fakeServers.push(srv);
    await actions.sessionCreate({ name: "rf-upload-ref", type: "real-firefox", wsUrl: srv.wsUrl });
    const rf = requireRealFirefox("rf-upload-ref");
    const bpCtx = bpContext(srv.tabs);

    const start = srv.recorded.length;
    await rf.upload("@e4", ["/tmp/resume.pdf"], {
      e4: { role: "textbox", name: "Resume", nth: 1, context: bpCtx },
    });
    const during = srv.recorded.slice(start);
    expect(during.map((c) => c.method)).toEqual(["script.callFunction", "input.setFiles"]);
    const args = JSON.stringify(during[0].params.arguments);
    expect(args).toContain('"ref"');
    expect(args).toContain("@e4");
    expect(args).toContain("textbox");
    expect(args).toContain("Resume");
    expect(args).toContain('"nth"');
    expect(during[0].params.target).toEqual({ context: bpCtx });
    expect(during[1].params).toEqual({
      context: bpCtx,
      element: { sharedId: UPLOAD_SHARED_ID },
      files: [resolve("/tmp/resume.pdf")],
    });

    const beforeStale = srv.recorded.length;
    await expect(
      rf.upload("@e8", ["/tmp/a.txt"], {
        e8: { role: "textbox", name: "Resume", context: "jv-tab-1" },
      }),
    ).rejects.toThrow("Ref '@e8' was captured on a different tab. Run browser_snapshot on the current tab first.");
    await expect(rf.upload("@e404", ["/tmp/a.txt"], {})).rejects.toThrow(
      "Ref '@e404' not found. Run browser_snapshot first to get current refs.",
    );
    expect(srv.recorded.length).toBe(beforeStale);
  });

  it("clears a file input when input.setFiles is given an empty list", async () => {
    const srv = await startFakeBidiServer();
    fakeServers.push(srv);
    await actions.sessionCreate({ name: "rf-upload-clear", type: "real-firefox", wsUrl: srv.wsUrl });
    const rf = requireRealFirefox("rf-upload-clear");
    const bpCtx = bpContext(srv.tabs);

    const start = srv.recorded.length;
    await rf.upload("input[type=file]", [], {});
    const during = srv.recorded.slice(start);
    expect(during.map((c) => c.method)).toEqual(["script.callFunction", "input.setFiles"]);
    expect(during[1].params).toEqual({
      context: bpCtx,
      element: { sharedId: UPLOAD_SHARED_ID },
      files: [],
    });
  });

  it("propagates BiDi file-input errors and in-page exceptions without rewriting them", async () => {
    let mode: "set-files" | "probe" = "set-files";
    const srv = await startFakeBidiServer({
      onCommand(cmd) {
        if (cmd.method === "input.setFiles" && mode === "set-files") {
          return {
            type: "error",
            id: cmd.id,
            error: "unable to set file input",
            message: "Element is not a file input",
          };
        }
        if (isUploadProbe(cmd) && mode === "probe") {
          return {
            type: "success",
            id: cmd.id,
            result: {
              type: "exception",
              exceptionDetails: { text: "Error: realm gone" },
              realm: "realm-1",
            },
          };
        }
        return undefined;
      },
    });
    fakeServers.push(srv);
    await actions.sessionCreate({ name: "rf-upload-err", type: "real-firefox", wsUrl: srv.wsUrl });
    const rf = requireRealFirefox("rf-upload-err");

    await expect(rf.upload("input[type=file]", ["rel-missing.txt"], {})).rejects.toThrow(
      "unable to set file input: Element is not a file input",
    );
    const setCmds = srv.recorded.filter((c) => c.method === "input.setFiles");
    expect(setCmds).toHaveLength(1);
    expect(setCmds[0].params.files).toEqual([resolve("rel-missing.txt")]);
    expect(setCmds[0].params.element).toEqual({ sharedId: UPLOAD_SHARED_ID });

    mode = "probe";
    const before = srv.recorded.length;
    await expect(rf.upload("input[type=file]", ["/tmp/a.txt"], {}, 1_000)).rejects.toThrow("Error: realm gone");
    const during = srv.recorded.slice(before);
    expect(during.filter(isUploadProbe)).toHaveLength(1);
    expect(during.some((c) => c.method === "input.setFiles")).toBe(false);
  });

  it("polls a missing file input until timeout and does not call input.setFiles", async () => {
    const srv = await startFakeBidiServer({
      onCommand(cmd) {
        if (!isUploadProbe(cmd)) return undefined;
        return {
          type: "success",
          id: cmd.id,
          result: { type: "success", result: { type: "null" }, realm: "realm-1" },
        };
      },
    });
    fakeServers.push(srv);
    await actions.sessionCreate({ name: "rf-upload-miss", type: "real-firefox", wsUrl: srv.wsUrl });
    const rf = requireRealFirefox("rf-upload-miss");

    const started = Date.now();
    await expect(rf.upload("input[type=file]", ["/tmp/a.txt"], {}, 350)).rejects.toThrow(
      'Timeout waiting for file input "input[type=file]". The element may not exist or may be slow to appear.',
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(srv.recorded.some((c) => c.method === "input.setFiles")).toBe(false);
    expect(srv.recorded.filter(isUploadProbe).length).toBeGreaterThan(0);
  });

  it("pins input.setFiles to the context captured at upload start across a tab switch", async () => {
    let heldOnce = false;
    const srv = await startFakeBidiServer({
      initialTabs: [{ context: "jv-tab-1", url: "https://x.com/home" }],
      holdCommand(cmd) {
        if (heldOnce || !isUploadProbe(cmd)) return false;
        heldOnce = true;
        return true;
      },
    });
    fakeServers.push(srv);
    await actions.sessionCreate({ name: "rf-upload-pin", type: "real-firefox", wsUrl: srv.wsUrl });
    const rf = requireRealFirefox("rf-upload-pin");
    const bpCtx = bpContext(srv.tabs);

    const uploadP = rf.upload("input[type=file]", ["/tmp/pin.txt"], {}).then(
      () => "ok" as const,
      (err: unknown) => err,
    );
    const waitUntil = Date.now() + 2_000;
    while (!srv.recorded.some(isUploadProbe) && Date.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(srv.recorded.some(isUploadProbe)).toBe(true);

    await actions.browserTabs({ session: "rf-upload-pin", action: "switch", index: 0 });
    expect(rf.currentContext()).toBe("jv-tab-1");
    expect(srv.recorded.some((c) => c.method === "input.setFiles")).toBe(false);

    srv.releaseHeld((cmd) => ({
      type: "success",
      id: cmd.id,
      result: {
        type: "success",
        result: {
          type: "node",
          sharedId: "shared-pinned",
          value: { nodeType: 1, localName: "input" },
        },
        realm: "realm-1",
      },
    }));

    expect(await uploadP).toBe("ok");
    const setCmd = srv.recorded.find((c) => c.method === "input.setFiles");
    expect(setCmd?.params).toEqual({
      context: bpCtx,
      element: { sharedId: "shared-pinned" },
      files: [resolve("/tmp/pin.txt")],
    });
    expect(rf.currentContext()).toBe("jv-tab-1");
    expect(srv.recorded.some((c) => c.method === "browsingContext.activate")).toBe(false);
    expect(srv.recorded.some((c) => c.method === "input.performActions")).toBe(false);
  });
});
