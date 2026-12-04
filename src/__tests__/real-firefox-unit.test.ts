import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeFrame, encodeFrame } from "../core/tauri.js";
import {
  buildKeyChordActions,
  connectRealFirefox,
  deserializeBidiValue,
  discoverBidiWsUrls,
  parseProfilesIni,
  validateLoopbackWsUrl,
} from "../core/real-firefox.js";
import { sessionManager } from "../core/sessions.js";
import * as actions from "../core/actions.js";

const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l2f5WQAAAABJRU5ErkJggg==";

interface RecordedBidiCommand {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

/**
 * Minimal loopback RFC 6455 WebSocket server speaking WebDriver BiDi for unit tests.
 */
async function startFakeBidiServer(options?: {
  initialTabs?: Array<{ context: string; url: string }>;
  onCommand?: (cmd: RecordedBidiCommand) => Record<string, unknown> | undefined;
}) {
  const recorded: RecordedBidiCommand[] = [];
  const sockets = new Set<Socket>();
  const tabs: Array<{ context: string; url: string; background?: boolean }> = (
    options?.initialTabs ?? [{ context: "user-tab-1", url: "https://x.com/home" }]
  ).map((t) => ({ ...t }));
  let tabSeq = 1;
  let scrollY = 0;
  let inputValue = "existing";
  let clickedCount = 0;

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

          const custom = options?.onCommand?.(cmd);
          if (custom) {
            conn.write(encodeFrame(JSON.stringify(custom)));
            continue;
          }

          const reply = (result: Record<string, unknown>) => {
            conn.write(encodeFrame(JSON.stringify({ type: "success", id: cmd.id, result })));
          };

          switch (cmd.method) {
            case "session.new":
              reply({ sessionId: "fake-bidi-session-1", capabilities: { browserName: "firefox" } });
              break;
            case "session.subscribe":
              reply({ subscription: "sub-1" });
              break;
            case "session.end":
              reply({});
              break;
            case "browsingContext.create": {
              const ctx = `bp-tab-${tabSeq++}`;
              tabs.push({ context: ctx, url: "about:blank", background: Boolean(cmd.params.background) });
              reply({ context: ctx });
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
                  let out = inputValue;
                  for (const s of steps) {
                    if (s.type !== "keyDown") continue;
                    if (s.value === "\uE003") out = "";
                    else if (s.value !== "\uE007" && s.value.codePointAt(0)! < 0xe000) out += s.value;
                  }
                  inputValue = out;
                } else if (src.type === "wheel") {
                  const steps = (src.actions as Array<{ deltaY?: number }>) ?? [];
                  for (const s of steps) scrollY += s.deltaY ?? 0;
                }
              }
              reply({});
              break;
            }
            case "input.releaseActions":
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
                      ["valueLength", { type: "number", value: inputValue.length }],
                      ["tagName", { type: "string", value: "input" }],
                    ],
                  },
                });
              } else if (fn.includes("element.select()")) {
                reply({ type: "success", result: { type: "boolean", value: inputValue.length > 0 } });
              } else if (fn.includes("w: Math.max(100")) {
                reply({
                  type: "success",
                  result: {
                    type: "object",
                    value: [
                      ["w", { type: "number", value: 1024 }],
                      ["h", { type: "number", value: 768 }],
                      ["sx", { type: "number", value: 0 }],
                      ["sy", { type: "number", value: scrollY }],
                    ],
                  },
                });
              } else if (fn.includes("sx:") && fn.includes("sy:")) {
                reply({
                  type: "success",
                  result: {
                    type: "object",
                    value: [
                      ["sx", { type: "number", value: 0 }],
                      ["sy", { type: "number", value: scrollY }],
                    ],
                  },
                });
              } else if (fn.includes("document.readyState")) {
                reply({ type: "success", result: { type: "string", value: "complete" } });
              } else if (fn.includes("desired ===")) {
                reply({ type: "success", result: { type: "boolean", value: true } });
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
    broadcast,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe("real-firefox unit tests (loopback, discovery, relaunch guard, BiDi mapping)", () => {
  const tempDirs: string[] = [];
  const fakeServers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    await sessionManager.destroyAll();
    while (fakeServers.length > 0) {
      await fakeServers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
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
    expect(parseProfilesIni(await (await import("node:fs/promises")).readFile(join(root, "profiles.ini"), "utf8"), root)).toEqual([
      profA,
      profB,
    ]);

    await writeFile(join(profA, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: 51111 }));
    await writeFile(join(profB, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: 52222 }));
    await writeFile(join(profB, ".parentlock"), "");

    const urls = await discoverBidiWsUrls({}, root);
    // Locked profile comes first, followed by unlocked profile, then default 9222 fallback
    expect(urls[0]).toBe("ws://127.0.0.1:52222/session");
    expect(urls[1]).toBe("ws://127.0.0.1:51111/session");
    expect(urls).toContain("ws://127.0.0.1:9222/session");

    // Non-loopback ws_host in WebDriverBiDiServer.json is explicitly refused
    await writeFile(join(profB, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "0.0.0.0", ws_port: 52222 }));
    await expect(discoverBidiWsUrls({ profileDir: profB }, root)).rejects.toThrow(/Refusing non-loopback/);
  });

  it("never relaunches Firefox without explicit --relaunch and gives a clear relaunch hint", async () => {
    const emptyProfile = await mkdtemp(join(tmpdir(), "bp-ff-nop-"));
    tempDirs.push(emptyProfile);
    const terminatePid = vi.fn();
    const startFirefoxBackground = vi.fn();

    await expect(
      connectRealFirefox(
        { sessionName: "x-likes", profileDir: emptyProfile },
        undefined,
        {
          findRunningFirefoxPids: async () => [42424],
          terminatePid,
          startFirefoxBackground,
        },
      ),
    ).rejects.toThrow(/Firefox is running without WebDriver BiDi enabled[\s\S]*--relaunch/);

    expect(terminatePid).not.toHaveBeenCalled();
    expect(startFirefoxBackground).not.toHaveBeenCalled();
  });

  it("quits cleanly with SIGTERM and restarts in background when --relaunch is explicitly set", async () => {
    const prof = await mkdtemp(join(tmpdir(), "bp-ff-relaunch-"));
    tempDirs.push(prof);

    let alive = true;
    const terminatePid = vi.fn(() => {
      alive = false;
    });
    let srv: Awaited<ReturnType<typeof startFakeBidiServer>> | undefined;
    const startFirefoxBackground = vi.fn(async () => {
      srv = await startFakeBidiServer();
      fakeServers.push(srv);
      await writeFile(join(prof, "WebDriverBiDiServer.json"), JSON.stringify({ ws_host: "127.0.0.1", ws_port: srv.port }));
    });

    const session = await connectRealFirefox(
      { sessionName: "x-relaunch", profileDir: prof, relaunch: true, startupTimeoutMs: 5000 },
      undefined,
      {
        findRunningFirefoxPids: async () => [51515],
        terminatePid,
        isPidAlive: () => alive,
        startFirefoxBackground,
      },
    );

    expect(terminatePid).toHaveBeenCalledWith(51515);
    expect(startFirefoxBackground).toHaveBeenCalledTimes(1);
    expect(session.sessionId).toBe("fake-bidi-session-1");
    await session.close();
  });

  it("maps bp actions onto BiDi, uses input.performActions, isolates tab ownership, and forbids storage save/load", async () => {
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

    // Verify dedicated tab opened with background: true (never steals focus)
    const createCmd = srv.recorded.find((c) => c.method === "browsingContext.create");
    expect(createCmd?.params).toEqual({ type: "tab", background: true });
    expect(srv.recorded.some((c) => c.method === "browsingContext.activate")).toBe(false);

    // Navigate, snapshot with refs, text, click via @e2, type+submit via @e3, scroll, press, screenshot
    await actions.browserNavigate({ session: "rf", url: "https://x.com/jv/likes" });
    const snap = await actions.browserSnapshot({ session: "rf" });
    expect(snap.text).toContain('[ref=e2]');
    expect(snap.text).toContain('[ref=e3]');

    const txt = await actions.browserText({ session: "rf" });
    expect(txt.text).toBe("Visible page body text");

    await actions.browserClick({ session: "rf", selector: "@e2" });
    await actions.browserType({ session: "rf", selector: "@e3", text: "bidi-query", submit: true });
    await actions.browserPressKey({ session: "rf", key: "Shift+Tab" });
    const scrollRes = await actions.browserScroll({ session: "rf", direction: "down", amount: 450 });
    expect(scrollRes.text).toContain("Scrolled (0, 450) to (0, 450)");

    const evalRes = await actions.browserEvaluate({ session: "rf", script: "state()" });
    expect(evalRes.data).toEqual({
      clicked: 2, // 1 from click(@e2) + 1 focus-click from type(@e3)
      typed: "bidi-query",
      scrollY: 450,
    });

    const shot = await actions.browserTakeScreenshot({ session: "rf", fullPage: true });
    expect(shot.image?.mimeType).toBe("image/png");
    expect(shot.image?.base64.length).toBeGreaterThan(20);
    const shotCmd = srv.recorded.find((c) => c.method === "browsingContext.captureScreenshot");
    expect(shotCmd?.params.origin).toBe("document");

    // Verify console/network events ignore JV's pre-existing tabs and capture only bp-owned tabs
    const bpCtx = String(createCmd?.params ? srv.tabs.find((t) => t.context.startsWith("bp-tab-"))?.context : "");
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

    // Tabs: list shows JV's tabs + bp tab; refusing to close JV's tab; new tab opens in background
    const tabList = await actions.browserTabs({ session: "rf", action: "list" });
    expect(tabList.text).toContain("https://mail.google.com/");
    await expect(actions.browserTabs({ session: "rf", action: "close", index: 0 })).rejects.toThrow(
      /Refusing to close tab 0/,
    );
    await actions.browserTabs({ session: "rf", action: "new", url: "https://x.com/explore" });
    expect(srv.tabs).toHaveLength(4); // 2 user tabs + 2 bp tabs

    // History back
    const backRes = await actions.browserNavigateBack({ session: "rf" });
    expect(backRes.text).toContain("http://127.0.0.1:8080/prev");

    // Storage save & load must ALWAYS refuse for real-firefox (never store cookies/credentials)
    await expect(actions.storageSave({ session: "rf", domain: "x.com" })).rejects.toThrow(
      /storage_save is not supported for real-firefox/,
    );
    await expect(actions.storageLoad({ name: "rf2", domain: "x.com", type: "real-firefox" })).rejects.toThrow(
      /storage_load is not supported for real-firefox/,
    );

    // Unsupported commands give clear runtime errors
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
    await expect(actions.browserFileUpload({ session: "rf", selector: "#f", files: ["/tmp/a"] })).rejects.toThrow(
      /browser_file_upload is not supported for real-firefox sessions/,
    );
    await expect(actions.browserHandleDialog({ session: "rf", action: "accept" })).rejects.toThrow(
      /browser_handle_dialog is not supported for real-firefox sessions/,
    );
    await expect(actions.browserDownloads({ session: "rf" })).rejects.toThrow(
      /browser_downloads is not supported for real-firefox sessions/,
    );
    await expect(actions.browserClick({ session: "rf", selector: "#btn", frame: "iframe#x" })).rejects.toThrow(
      /iframe --frame scoping is not supported for real-firefox sessions/,
    );

    // Destroy session: closes BOTH bp-owned tabs, leaves BOTH of JV's tabs intact, and calls session.end!
    await actions.sessionDestroy({ name: "rf" });
    expect(srv.tabs.map((t) => t.context)).toEqual(["jv-tab-mail", "jv-tab-x"]);
    expect(srv.recorded.some((c) => c.method === "session.end")).toBe(true);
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
});
