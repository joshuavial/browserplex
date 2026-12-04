import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as actions from "../core/actions.js";
import { sessionManager } from "../core/sessions.js";

const RUN_LIVE = process.env.REAL_FIREFOX_TEST === "1";
const FIREFOX_BIN =
  process.env.FIREFOX_BIN ?? "/Applications/Firefox.app/Contents/MacOS/firefox";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe.skipIf(!RUN_LIVE)("real-firefox live WebDriver BiDi integration (throwaway headless profile)", () => {
  let profileDir = "";
  let outDir = "";
  let firefoxProc: ChildProcess | undefined;
  let server: http.Server | undefined;
  let baseUrl = "";
  let bidiPort = 0;

  beforeAll(async () => {
    await access(FIREFOX_BIN);
    profileDir = await mkdtemp(join(tmpdir(), "bp-real-ff-throwaway-"));
    outDir = await mkdtemp(join(tmpdir(), "bp-real-ff-shots-"));

    server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/user-tab")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><html><head><title>User Private Tab</title></head><body><h1>Do Not Close Me</h1></body></html>");
        return;
      }
      if (url.startsWith("/second")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><html><head><title>Second Local Page</title></head><body><h1>Second Page</h1></body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html>
<html>
  <head><title>Local BiDi Feed</title></head>
  <body style="margin:0; height:3200px; font-family:sans-serif;">
    <main>
      <h1>Liked Posts</h1>
      <p id="summary">Signed-in local test feed on 127.0.0.1.</p>
      <button id="like-btn" style="padding:10px 16px;" onclick="window.__likes = (window.__likes || 0) + 1; document.getElementById('count').textContent = 'Likes: ' + window.__likes;">Like Post</button>
      <div id="count">Likes: 0</div>
      <form id="search-form" onsubmit="event.preventDefault(); document.body.dataset.submittedQuery = document.getElementById('q').value;">
        <input id="q" type="text" placeholder="Filter likes" value="stale-value" />
      </form>
      <a href="/second">Open Second Page</a>
      <div style="margin-top:1800px;" id="bottom-marker">Bottom of feed</div>
    </main>
  </body>
</html>`);
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const srvPort = (server.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${srvPort}`;

    // Launch real Firefox ONLY against the throwaway temp profile in headless mode on 127.0.0.1:0.
    firefoxProc = spawn(
      FIREFOX_BIN,
      ["-profile", profileDir, "-no-remote", "--remote-debugging-port", "0", "-headless"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    for (let i = 0; i < 150; i++) {
      try {
        const raw = await readFile(join(profileDir, "WebDriverBiDiServer.json"), "utf8");
        const parsed = JSON.parse(raw) as { ws_host?: string; ws_port?: number };
        if (parsed.ws_port) {
          expect(parsed.ws_host).toBe("127.0.0.1");
          bidiPort = parsed.ws_port;
          break;
        }
      } catch {
        // Wait for Firefox to write WebDriverBiDiServer.json
      }
      await sleep(100);
    }
    expect(bidiPort).toBeGreaterThan(0);

    // Navigate Firefox's pre-existing initial tab to /user-tab so we can prove bp leaves it untouched!
    const setupWs = new WebSocket(`ws://127.0.0.1:${bidiPort}/session`);
    await new Promise<void>((res, rej) => {
      setupWs.addEventListener("open", () => res(), { once: true });
      setupWs.addEventListener("error", () => rej(new Error("setup ws error")), { once: true });
    });
    let seq = 1;
    const callSetup = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = seq++;
        const onMsg = (ev: MessageEvent) => {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (msg.id !== id) return;
          setupWs.removeEventListener("message", onMsg);
          if (msg.type === "success") resolve((msg.result as Record<string, unknown>) ?? {});
          else reject(new Error(JSON.stringify(msg)));
        };
        setupWs.addEventListener("message", onMsg);
        setupWs.send(JSON.stringify({ id, method, params }));
      });
    await callSetup("session.new", { capabilities: {} });
    const tree = await callSetup("browsingContext.getTree", { maxDepth: 0 });
    const initialCtx = (tree.contexts as Array<{ context: string }>)[0].context;
    await callSetup("browsingContext.navigate", {
      context: initialCtx,
      url: `${baseUrl}/user-tab`,
      wait: "complete",
    });
    await callSetup("session.end", {});
    setupWs.close();
  }, 45_000);

  afterAll(async () => {
    await sessionManager.destroyAll().catch(() => {});
    if (firefoxProc && firefoxProc.exitCode === null) {
      const exited = new Promise<void>((r) => firefoxProc!.once("exit", () => r()));
      firefoxProc.kill("SIGTERM");
      await Promise.race([exited, sleep(5_000)]);
    }
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
    }
    if (profileDir) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    if (outDir) await rm(outDir, { recursive: true, force: true }).catch(() => {});
  });

  it("attaches to real Firefox over BiDi, drives navigate/text/snapshot/eval/click/type/scroll/screenshot/tabs, and leaves pre-existing tabs intact on destroy", async () => {
    // Attach via profile discovery (WebDriverBiDiServer.json in the throwaway profile)
    const created = await actions.sessionCreate({
      name: "live-ff",
      type: "real-firefox",
      firefoxProfile: profileDir,
    });
    expect(created.text).toContain(`ws://127.0.0.1:${bidiPort}/session`);

    // Navigate bp's background tab to the local test page
    const nav = await actions.browserNavigate({ session: "live-ff", url: `${baseUrl}/` });
    expect(nav.text).toBe(`Navigated to ${baseUrl}/`);

    // Page text extraction
    const fullText = await actions.browserText({ session: "live-ff" });
    expect(fullText.text).toContain("Liked Posts");
    expect(fullText.text).toContain("Signed-in local test feed on 127.0.0.1.");

    // Snapshot with @eN refs
    const snap = await actions.browserSnapshot({ session: "live-ff" });
    expect(snap.text).toContain('heading "Liked Posts"');
    expect(snap.text).toContain('button "Like Post"');
    expect(snap.text).toContain('textbox "Filter likes"');

    const s = sessionManager.getOrThrow("live-ff");
    const likeRefEntry = Object.entries(s.refMap).find(
      ([, v]) => v.role === "button" && v.name === "Like Post",
    );
    const inputRefEntry = Object.entries(s.refMap).find(
      ([, v]) => v.role === "textbox" && v.name === "Filter likes",
    );
    expect(likeRefEntry).toBeDefined();
    expect(inputRefEntry).toBeDefined();

    // Click via BiDi input.performActions using @ref
    await actions.browserClick({ session: "live-ff", selector: `@${likeRefEntry![0]}` });
    const countText = await actions.browserText({ session: "live-ff", selector: "#count" });
    expect(countText.text).toBe("Likes: 1");

    // Type + submit via BiDi input.performActions (replaces pre-existing "stale-value")
    await actions.browserType({
      session: "live-ff",
      selector: `@${inputRefEntry![0]}`,
      text: "webdriver-bidi",
      submit: true,
    });
    const evalSubmitted = await actions.browserEvaluate({
      session: "live-ff",
      script: "({ value: document.getElementById('q').value, submitted: document.body.dataset.submittedQuery })",
    });
    expect(evalSubmitted.data).toEqual({
      value: "webdriver-bidi",
      submitted: "webdriver-bidi",
    });

    // Scroll down
    const scrolled = await actions.browserScroll({ session: "live-ff", direction: "down", amount: 700 });
    expect((scrolled.data as { scrollY: number }).scrollY).toBeGreaterThanOrEqual(700);

    // Screenshot (viewport + saved file)
    const shotPath = join(outDir, "live-ff.png");
    const shot = await actions.browserTakeScreenshot({ session: "live-ff", savePath: shotPath });
    expect(shot.text).toContain(shotPath);
    const pngBytes = await readFile(shotPath);
    expect(pngBytes[0]).toBe(0x89);
    expect(pngBytes[1]).toBe(0x50);
    expect(pngBytes[2]).toBe(0x4e);
    expect(pngBytes[3]).toBe(0x47);

    // Tabs: list shows pre-existing /user-tab + bp's tab; opening a new tab stays in background; user tab cannot be closed
    const tabsBefore = await actions.browserTabs({ session: "live-ff", action: "list" });
    expect(tabsBefore.text).toContain(`${baseUrl}/user-tab`);
    const userTabIdx = (tabsBefore.data as Array<{ index: number; owned: boolean }>).find((t) => !t.owned)!.index;
    await expect(
      actions.browserTabs({ session: "live-ff", action: "close", index: userTabIdx }),
    ).rejects.toThrow(/Refusing to close tab/);

    await actions.browserTabs({ session: "live-ff", action: "new", url: `${baseUrl}/second` });
    const secondTitle = await actions.browserEvaluate({ session: "live-ff", script: "document.title" });
    expect(secondTitle.data).toBe("Second Local Page");

    // Storage save is strictly refused
    await expect(actions.storageSave({ session: "live-ff", domain: "127.0.0.1" })).rejects.toThrow(
      /not supported for real-firefox/,
    );

    // Destroy bp session -> ends BiDi session and closes ONLY bp's 2 tabs, leaving /user-tab open!
    await actions.sessionDestroy({ name: "live-ff" });

    // Reconnect briefly with raw BiDi to verify Firefox is still running and ONLY /user-tab remains!
    const verifyWs = new WebSocket(`ws://127.0.0.1:${bidiPort}/session`);
    await new Promise<void>((res, rej) => {
      verifyWs.addEventListener("open", () => res(), { once: true });
      verifyWs.addEventListener("error", () => rej(new Error("verify ws error")), { once: true });
    });
    const remainingUrls = await new Promise<string[]>((resolve, reject) => {
      verifyWs.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (msg.id === 1) {
          verifyWs.send(JSON.stringify({ id: 2, method: "browsingContext.getTree", params: { maxDepth: 0 } }));
        } else if (msg.id === 2) {
          const ctxs = ((msg.result as { contexts: Array<{ url: string }> }).contexts ?? []).map((c) => c.url);
          verifyWs.send(JSON.stringify({ id: 3, method: "session.end", params: {} }));
          resolve(ctxs);
        }
      });
      verifyWs.addEventListener("error", () => reject(new Error("verify error")));
      verifyWs.send(JSON.stringify({ id: 1, method: "session.new", params: { capabilities: {} } }));
    });
    verifyWs.close();

    expect(remainingUrls).toEqual([`${baseUrl}/user-tab`]);
  }, 45_000);
});
