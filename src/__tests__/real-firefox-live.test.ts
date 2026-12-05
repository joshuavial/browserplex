import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as actions from "../core/actions.js";
import {
  connectRealFirefox,
  defaultFindProfileOwnerPids,
  defaultStartFirefoxBackground,
} from "../core/real-firefox.js";
import { sessionManager } from "../core/sessions.js";

const RUN_LIVE = process.env.REAL_FIREFOX_TEST === "1";
const FIREFOX_BIN =
  process.env.FIREFOX_BIN ?? "/Applications/Firefox.app/Contents/MacOS/firefox";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe.skipIf(!RUN_LIVE)("real-firefox live WebDriver BiDi integration (throwaway headless profile)", () => {
  let profileDir = "";
  let relaunchProfileDir = "";
  let normalRestartProfile: string | undefined;
  let outDir = "";
  let firefoxProc: ChildProcess | undefined;
  let extraProcs: ChildProcess[] = [];
  let server: http.Server | undefined;
  let baseUrl = "";
  let bidiPort = 0;
  let restoredTabHits = 0;

  beforeAll(async () => {
    await access(FIREFOX_BIN);
    profileDir = await mkdtemp(join(tmpdir(), "bp-real-ff-throwaway-"));
    relaunchProfileDir = await mkdtemp(join(tmpdir(), "bp-real-ff-relaunch-live-"));
    outDir = await mkdtemp(join(tmpdir(), "bp-real-ff-shots-"));

    server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/user-tab")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<!doctype html><html><head><title>User Private Tab</title></head>` +
            `<body style="margin:0;height:3000px;"><h1>Do Not Close Me</h1></body></html>`,
        );
        return;
      }
      if (url.startsWith("/restored-tab")) {
        restoredTabHits++;
        res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
        res.end("<!doctype html><html><head><title>Restored User Session</title></head><body><h1>Restored OK</h1></body></html>");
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

      <!-- Outside vs inside duplicate buttons + hidden ancestor controls for scoped snapshot verification -->
      <button id="outside-del" onclick="document.body.dataset.deletedTarget = 'outside'">Delete</button>
      <div style="display:none"><button id="hidden-del" onclick="document.body.dataset.deletedTarget = 'hidden'">Delete</button></div>
      <div aria-hidden="true"><button id="aria-hidden-del" onclick="document.body.dataset.deletedTarget = 'aria-hidden'">Delete</button></div>
      <section id="scoped-panel" aria-label="Scoped Panel">
        <div style="display:none"><button onclick="document.body.dataset.deletedTarget = 'scoped-hidden'">Delete</button></div>
        <button id="inside-del" onclick="document.body.dataset.deletedTarget = 'inside'">Delete</button>
      </section>

      <!-- Interactive (<p><a>) and maxDepth snapshot ref parity fixtures -->
      <div id="parity-box">
        <p>Intro text with <a href="#para-del" id="para-del-link" onclick="event.preventDefault(); document.body.dataset.clickedLink = 'inner-para'">DeleteLink</a></p>
        <a href="#outer-del" id="outer-del-link" onclick="event.preventDefault(); document.body.dataset.clickedLink = 'outer'">DeleteLink</a>
      </div>
      <div id="depth-box">
        <section aria-label="Outer Section">
          <section aria-label="Inner Deep Section">
            <button id="deep-btn" onclick="document.body.dataset.depthTarget = 'deep'">DepthAction</button>
          </section>
        </section>
        <button id="shallow-btn" onclick="document.body.dataset.depthTarget = 'shallow'">DepthAction</button>
      </div>

      <form id="search-form" onsubmit="event.preventDefault(); document.body.dataset.submittedQuery = document.getElementById('q').value;">
        <input id="q" type="text" placeholder="Filter likes" value="stale-value" />
      </form>
      <input id="unnamed-inp" type="text" value="old" />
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

    for (let i = 0; i < 400; i++) {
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
  }, 90_000);

  afterAll(async () => {
    await sessionManager.destroyAll().catch(() => {});
    for (const proc of [firefoxProc, ...extraProcs]) {
      if (proc && proc.exitCode === null) {
        const exited = new Promise<void>((r) => proc.once("exit", () => r()));
        proc.kill("SIGTERM");
        await Promise.race([exited, sleep(5_000)]);
      }
    }
    if (relaunchProfileDir) {
      const pids = await defaultFindProfileOwnerPids(relaunchProfileDir).catch(() => []);
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Already exited
        }
      }
      await sleep(500);
    }
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
    }
    if (profileDir) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
    if (relaunchProfileDir) await rm(relaunchProfileDir, { recursive: true, force: true }).catch(() => {});
    if (outDir) await rm(outDir, { recursive: true, force: true }).catch(() => {});
  });

  it("attaches to real Firefox over BiDi, drives navigate/text/snapshot/eval/click/type/scroll/screenshot/tabs, and leaves pre-existing tabs intact on destroy", async () => {
    const created = await actions.sessionCreate({
      name: "live-ff",
      type: "real-firefox",
      firefoxProfile: profileDir,
    });
    expect(created.text).toContain(`ws://127.0.0.1:${bidiPort}/session`);

    const nav = await actions.browserNavigate({ session: "live-ff", url: `${baseUrl}/` });
    expect(nav.text).toBe(`Navigated to ${baseUrl}/`);

    const fullText = await actions.browserText({ session: "live-ff" });
    expect(fullText.text).toContain("Liked Posts");
    expect(fullText.text).toContain("Signed-in local test feed on 127.0.0.1.");

    const snap = await actions.browserSnapshot({ session: "live-ff" });
    expect(snap.text).toContain('heading "Liked Posts"');
    expect(snap.text).toContain('button "Like Post"');
    expect(snap.text).toContain('textbox "Filter likes"');
    // Hidden ancestor buttons are excluded from snapshot
    const s = sessionManager.getOrThrow("live-ff");
    const deleteRefsFull = Object.entries(s.refMap).filter(([, v]) => v.role === "button" && v.name === "Delete");
    expect(deleteRefsFull).toHaveLength(2); // #outside-del and #inside-del only (not #hidden-del or #aria-hidden-del)

    const likeRefEntry = Object.entries(s.refMap).find(
      ([, v]) => v.role === "button" && v.name === "Like Post",
    );
    const namedInputRefEntry = Object.entries(s.refMap).find(
      ([, v]) => v.role === "textbox" && v.name === "Filter likes",
    );
    const unnamedInputRefEntry = Object.entries(s.refMap).find(
      ([, v]) => v.role === "textbox" && !v.name,
    );
    expect(likeRefEntry).toBeDefined();
    expect(namedInputRefEntry).toBeDefined();
    expect(unnamedInputRefEntry).toBeDefined();

    // Click via BiDi input.performActions using @ref
    await actions.browserClick({ session: "live-ff", selector: `@${likeRefEntry![0]}` });
    const countText = await actions.browserText({ session: "live-ff", selector: "#count" });
    expect(countText.text).toBe("Likes: 1");

    // Type into unnamed input via @ref -> must target ONLY #unnamed-inp, NOT the named #q input!
    await actions.browserType({
      session: "live-ff",
      selector: `@${unnamedInputRefEntry![0]}`,
      text: "unnamed-ok",
      submit: false,
    });
    // Type + submit into named input via @ref -> clears pre-existing "stale-value" purely via input.performActions
    await actions.browserType({
      session: "live-ff",
      selector: `@${namedInputRefEntry![0]}`,
      text: "webdriver-bidi",
      submit: true,
    });
    const evalInputs = await actions.browserEvaluate({
      session: "live-ff",
      script: "({ q: document.getElementById('q').value, unnamed: document.getElementById('unnamed-inp').value, submitted: document.body.dataset.submittedQuery })",
    });
    expect(evalInputs.data).toEqual({
      q: "webdriver-bidi",
      unnamed: "unnamed-ok",
      submitted: "webdriver-bidi",
    });

    // Scoped snapshot (--selector "#scoped-panel"): @e1 inside #scoped-panel must click #inside-del, NOT #outside-del!
    const scopedSnap = await actions.browserSnapshot({ session: "live-ff", selector: "#scoped-panel" });
    expect(scopedSnap.text).toContain('button "Delete" [ref=e2]');
    await actions.browserClick({ session: "live-ff", selector: "@e2" });
    const deletedTarget = await actions.browserEvaluate({
      session: "live-ff",
      script: "document.body.dataset.deletedTarget",
    });
    expect(deletedTarget.data).toBe("inside");

    // Interactive snapshot (--interactive --selector "#parity-box"): inner <p><a>DeleteLink</a></p> ref resolves to inner link, not outer!
    const interactiveSnap = await actions.browserSnapshot({
      session: "live-ff",
      interactive: true,
      selector: "#parity-box",
    });
    expect(interactiveSnap.text).toContain('link "DeleteLink" [ref=e1]');
    await actions.browserClick({ session: "live-ff", selector: "@e1" });
    const clickedLink = await actions.browserEvaluate({
      session: "live-ff",
      script: "document.body.dataset.clickedLink",
    });
    expect(clickedLink.data).toBe("inner-para");

    // Depth-limited snapshot (--max-depth 0 --selector "#depth-box"): omits nested deep button and @ref clicks shallow button!
    const depthSnap = await actions.browserSnapshot({
      session: "live-ff",
      maxDepth: 0,
      selector: "#depth-box",
    });
    expect(depthSnap.text).toContain('button "DepthAction"');
    const depthRef = Object.entries(sessionManager.getOrThrow("live-ff").refMap).find(
      ([, v]) => v.role === "button" && v.name === "DepthAction",
    );
    expect(depthRef).toBeDefined();
    await actions.browserClick({ session: "live-ff", selector: `@${depthRef![0]}` });
    const depthTarget = await actions.browserEvaluate({
      session: "live-ff",
      script: "document.body.dataset.depthTarget",
    });
    expect(depthTarget.data).toBe("shallow");

    // On bp's background tab (document.hidden === true), pure BiDi wheel raises an explicit background-tab error
    await expect(actions.browserScroll({ session: "live-ff", direction: "down", amount: 700 })).rejects.toThrow(
      /Firefox tab is in the background/,
    );

    // Screenshot (viewport + saved file)
    const shotPath = join(outDir, "live-ff.png");
    const shot = await actions.browserTakeScreenshot({ session: "live-ff", savePath: shotPath });
    expect(shot.text).toContain(shotPath);
    const pngBytes = await readFile(shotPath);
    expect(pngBytes[0]).toBe(0x89);
    expect(pngBytes[1]).toBe(0x50);
    expect(pngBytes[2]).toBe(0x4e);
    expect(pngBytes[3]).toBe(0x47);

    // Tabs: list shows pre-existing /user-tab + bp's tab; switching to active tab allows pure BiDi wheel scroll; user tab cannot be closed
    const tabsBefore = await actions.browserTabs({ session: "live-ff", action: "list" });
    expect(tabsBefore.text).toContain(`${baseUrl}/user-tab`);
    const userTabIdx = (tabsBefore.data as Array<{ index: number; owned: boolean }>).find((t) => !t.owned)!.index;
    await expect(
      actions.browserTabs({ session: "live-ff", action: "close", index: userTabIdx }),
    ).rejects.toThrow(/Refusing to close tab/);

    // Switch target to the window's active tab (without activating OS window) and prove pure BiDi input.performActions wheel scrolls it!
    await actions.browserTabs({ session: "live-ff", action: "switch", index: userTabIdx });
    const scrolledActive = await actions.browserScroll({ session: "live-ff", direction: "down", amount: 650 });
    expect((scrolledActive.data as { scrollY: number }).scrollY).toBeGreaterThan(0);
    // Reset user-tab scroll position to 0 so user tab state is clean
    await actions.browserScroll({ session: "live-ff", direction: "up", amount: 700 });

    await actions.browserTabs({ session: "live-ff", action: "new", url: `${baseUrl}/second` });
    const secondTitle = await actions.browserEvaluate({ session: "live-ff", script: "document.title" });
    expect(secondTitle.data).toBe("Second Local Page");

    await expect(actions.storageSave({ session: "live-ff", domain: "127.0.0.1" })).rejects.toThrow(
      /not supported for real-firefox/,
    );

    const largeEval = await actions.browserEvaluate({
      session: "live-ff",
      script: "'FF-HEAD-' + 'z'.repeat(204784) + '-FF-TAIL'",
    });
    expect(largeEval.data).toBe("FF-HEAD-" + "z".repeat(204784) + "-FF-TAIL");
    expect((largeEval.data as string).length).toBe(204_800);

    // Destroy bp session -> ends BiDi session and closes ONLY bp's 2 tabs, leaving /user-tab open!
    await actions.sessionDestroy({ name: "live-ff" });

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
  }, 60_000);

  it("returns a full 200 KB bp eval string via CLI + isolated BROWSERPLEX_DIR daemon on real-firefox without 64 KB pipe truncation", async () => {
    const cliEntry = resolve("dist/cli/index.js");
    if (!existsSync(cliEntry)) {
      execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc")], { stdio: "inherit" });
    }
    const daemonDir = await mkdtemp(join(tmpdir(), "bp-real-ff-cli-"));
    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      BROWSERPLEX_DIR: daemonDir,
      BROWSERPLEX_IDLE_MS: "0",
    };
    const runBp = (args: string[]) =>
      new Promise<{ code: number; out: string; err: string }>((res) => {
        execFile(
          process.execPath,
          [cliEntry, ...args],
          { env: cliEnv, maxBuffer: 32 * 1024 * 1024 },
          (e, so, se) =>
            res({
              code: (e as { code?: number } | null)?.code ?? 0,
              out: (so || "").trim(),
              err: (se || "").trim(),
            }),
        );
      });

    try {
      const created = await runBp([
        "session",
        "create",
        "cli-ff",
        "--browser",
        "real-firefox",
        "--firefox-profile",
        profileDir,
      ]);
      expect(created.code).toBe(0);

      const expected = "CLI-FF-START-" + "q".repeat(204776) + "-CLI-FF-END";
      expect(expected.length).toBe(204_800);
      const evaluated = await runBp([
        "eval",
        "-s",
        "cli-ff",
        "'CLI-FF-START-' + 'q'.repeat(204776) + '-CLI-FF-END'",
      ]);
      expect(evaluated.code).toBe(0);
      expect(evaluated.err).toBe("");
      expect(JSON.parse(evaluated.out)).toBe(expected);
    } finally {
      await runBp(["session", "destroy", "cli-ff"]).catch(() => {});
      await runBp(["daemon", "stop"]).catch(() => {});
      await rm(daemonDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 90_000);

  it("gracefully quits ONLY the target profile on --relaunch and restores tabs via one-shot restore under default startup prefs", async () => {
    // Deliberately omit browser.startup.page = 3 so Firefox uses its default homepage startup (1)!
    await writeFile(
      join(relaunchProfileDir, "user.js"),
      [
        'user_pref("browser.shell.checkDefaultBrowser", false);',
        'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
        'user_pref("browser.startup.homepage_override.mstone", "ignore");',
        'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
        // A fresh profile otherwise sometimes opens Firefox's onboarding page (firefox.com/.../m/shape/)
        // and about:home on the relaunch instead of restoring the session (seen on Firefox 161).
        'user_pref("startup.homepage_welcome_url", "");',
        'user_pref("startup.homepage_welcome_url.additional", "");',
        'user_pref("browser.aboutwelcome.enabled", false);',
        // The onboarding page arrives as a remotely enrolled one-time override (Nimbus/Normandy).
        'user_pref("browser.startup.homepage_override.once", "");',
        'user_pref("app.normandy.enabled", false);',
        'user_pref("messaging-system.rsexperimentloader.enabled", false);',
        'user_pref("datareporting.healthreport.uploadEnabled", false);',
      ].join("\n") + "\n",
    );

    // 1. Start throwaway Firefox WITHOUT --remote-debugging-port at /restored-tab
    // (Note: firefoxProc from beforeAll is ALSO running concurrently on `profileDir`!)
    const noBidiProc = spawn(
      FIREFOX_BIN,
      ["-profile", relaunchProfileDir, "-no-remote", "-headless", `${baseUrl}/restored-tab`],
      { stdio: "ignore" },
    );
    extraProcs.push(noBidiProc);
    const noBidiExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      noBidiProc.once("exit", (code, signal) => r({ code, signal })),
    );

    for (let i = 0; i < 600 && restoredTabHits < 1; i++) {
      await sleep(100);
    }
    expect(restoredTabHits).toBeGreaterThanOrEqual(1);
    await sleep(2500);
    expect(noBidiProc.exitCode).toBeNull();
    expect(firefoxProc?.exitCode).toBeNull();

    let checkpointsAtQuit: Record<string, boolean> = {};

    // 2. Call connectRealFirefox with relaunch: true using REAL defaultFindRunningFirefoxPids,
    // REAL defaultFindProfileOwnerPids (lsof .parentlock), and REAL defaultRequestGracefulQuit!
    const session = await connectRealFirefox(
      {
        sessionName: "relaunch-live",
        profileDir: relaunchProfileDir,
        firefoxApp: FIREFOX_BIN,
        relaunch: true,
        startupTimeoutMs: 60_000,
      },
      undefined,
      {
        startFirefoxBackground: async (app, port, prof) => {
          if (port === null) {
            // browserplex-7i1: the normal restart when the session closes.
            normalRestartProfile = prof;
            await defaultStartFirefoxBackground(app, null, prof, ["-headless"]);
            return;
          }
          expect(port).toBe(0);
          expect(prof).toBe(relaunchProfileDir);
          checkpointsAtQuit = JSON.parse(
            await readFile(join(prof!, "sessionCheckpoints.json"), "utf8"),
          ) as Record<string, boolean>;
          await defaultStartFirefoxBackground(app, port, prof, ["-headless"]);
        },
      },
    );

    // Verify ONLY noBidiProc exited cleanly (code 0, no signal) while unrelated firefoxProc stayed running!
    expect(await noBidiExit).toEqual({ code: 0, signal: null });
    expect(firefoxProc?.exitCode).toBeNull();
    expect(checkpointsAtQuit["quit-application"]).toBe(true);
    expect(checkpointsAtQuit["sessionstore-final-state-write-complete"]).toBe(true);

    // Poll tabs to confirm Firefox restored /restored-tab alongside bp's new background tab
    // (up to 15s: session restore lags well past 6s when the Mac is loaded).
    let tabUrls: string[] = [];
    for (let i = 0; i < 75; i++) {
      const list = await session.tabs({ action: "list" });
      tabUrls = (list.data ?? []).map((t) => t.url);
      if (tabUrls.includes(`${baseUrl}/restored-tab`)) break;
      await sleep(200);
    }
    expect(tabUrls).toContain(`${baseUrl}/restored-tab`);

    // browserplex-7i1: closing the last session quits the remote-mode Firefox and starts it again
    // without --remote-debugging-port.
    const remotePid = (await defaultFindProfileOwnerPids(relaunchProfileDir))[0];
    await session.close();
    expect(normalRestartProfile).toBe(relaunchProfileDir);
    let restartedPids: number[] = [];
    for (let i = 0; i < 100 && (restartedPids.length === 0 || restartedPids.includes(remotePid)); i++) {
      await sleep(200);
      restartedPids = await defaultFindProfileOwnerPids(relaunchProfileDir).catch(() => []);
    }
    expect(restartedPids.length).toBe(1);
    expect(restartedPids[0]).not.toBe(remotePid);
    await sleep(3_000); // let startup finish: a remote agent would have bound its port by now
    expect(existsSync(join(relaunchProfileDir, "WebDriverBiDiServer.json"))).toBe(false);
    const listening = await new Promise<string>((res) =>
      execFile("/usr/sbin/lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", String(restartedPids[0])], (_e, so) => res(String(so))),
    );
    expect(listening.trim()).toBe("");
  }, 180_000);
});
