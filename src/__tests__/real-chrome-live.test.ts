import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as actions from "../core/actions.js";
import { parseDevToolsActivePort } from "../core/real-chrome.js";
import { sessionManager } from "../core/sessions.js";

const RUN_LIVE = process.env.REAL_CHROME_TEST === "1";
const CHROME_BIN =
  process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function queryChromeTargets(wsUrl: string): Promise<Array<{ targetId: string; type: string; url: string }>> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((res, rej) => {
    ws.addEventListener("open", () => res(), { once: true });
    ws.addEventListener("error", () => rej(new Error("CDP verify WebSocket error")), { once: true });
  });
  try {
    return await new Promise((resolve, reject) => {
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: { targetInfos?: Array<{ targetId: string; type: string; url: string }> };
        };
        if (msg.id === 1) {
          resolve(msg.result?.targetInfos ?? []);
        }
      });
      ws.addEventListener("error", () => reject(new Error("CDP verify error")));
      ws.send(JSON.stringify({ id: 1, method: "Target.getTargets" }));
    });
  } finally {
    ws.close();
  }
}

describe.skipIf(!RUN_LIVE)("real-chrome live CDP integration (throwaway headless user-data-dir)", () => {
  let userDataDir = "";
  let userDownloadsDir = "";
  let outDir = "";
  let chromeProc: ChildProcess | undefined;
  let server: http.Server | undefined;
  let baseUrl = "";
  let cdpPort = 0;
  let cdpWsUrl = "";
  let userTabLoaded = false;
  let latestUserTabState: { isDark: boolean; darkFlips: number } | null = null;
  let triggerUserDownloadOnNextPoll = false;

  beforeAll(async () => {
    await access(CHROME_BIN);
    userDataDir = await mkdtemp(join(tmpdir(), "bp-real-chrome-throwaway-"));
    userDownloadsDir = await mkdtemp(join(tmpdir(), "bp-real-chrome-user-dl-"));
    outDir = await mkdtemp(join(tmpdir(), "bp-real-chrome-shots-"));

    // Seed throwaway Chrome profile's native download directory so we can prove attaching bp
    // does NOT hijack user downloads into Playwright's temporary artifactsDir.
    await mkdir(join(userDataDir, "Default"), { recursive: true });
    await writeFile(
      join(userDataDir, "Default", "Preferences"),
      JSON.stringify({
        download: {
          default_directory: userDownloadsDir,
          prompt_for_download: false,
          directory_upgrade: true,
        },
      }),
      "utf8",
    );

    server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/user-poll")) {
        const parsed = new URL(url, "http://127.0.0.1");
        latestUserTabState = {
          isDark: parsed.searchParams.get("dark") === "1",
          darkFlips: Number(parsed.searchParams.get("flips") ?? "0"),
        };
        const doDownload = triggerUserDownloadOnNextPoll;
        triggerUserDownloadOnNextPoll = false;
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ triggerDownload: doDownload }));
        return;
      }
      if (url.startsWith("/user-download-file")) {
        res.writeHead(200, {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="user-native-download.txt"',
        });
        res.end("USER_DOWNLOAD_PRESERVED_OK");
        return;
      }
      if (url.startsWith("/user-tab")) {
        userTabLoaded = true;
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<!doctype html><html><head><title>User Private Tab</title></head>` +
            `<body style="margin:0;height:2400px;"><h1>Do Not Touch User Tab</h1>` +
            `<a id="dl-link" href="/user-download-file" download="user-native-download.txt">Download</a>` +
            `<script>` +
            `console.log("USER_PRIVATE_CONSOLE");` +
            `let flips = 0;` +
            `const mq = window.matchMedia("(prefers-color-scheme: dark)");` +
            `mq.addEventListener("change", () => { flips++; });` +
            `setInterval(async () => {` +
            `  console.log("USER_HEARTBEAT");` +
            `  const r = await fetch("/user-poll?dark=" + (mq.matches ? "1" : "0") + "&flips=" + flips);` +
            `  const j = await r.json();` +
            `  if (j.triggerDownload) document.getElementById("dl-link").click();` +
            `}, 150);` +
            `</script>` +
            `</body></html>`,
        );
        return;
      }
      if (url.startsWith("/second")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<!doctype html><html><head><title>Second Chrome Tab</title></head><body><h1>Second Page</h1></body></html>");
        return;
      }
      if (url.startsWith("/embed-frame")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<!doctype html><html><body><button id="frame-btn" onclick="this.textContent='FrameClicked'">FrameAction</button></body></html>`,
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html>
<html>
  <head><title>Local Chrome CDP Feed</title></head>
  <body style="margin:0; height:3200px; font-family:sans-serif;">
    <main>
      <h1>Liked Posts</h1>
      <p id="summary">Signed-in local Chrome test feed on 127.0.0.1.</p>
      <button id="like-btn" style="padding:10px 16px;" onclick="window.__likes = (window.__likes || 0) + 1; document.getElementById('count').textContent = 'Likes: ' + window.__likes;">Like Post</button>
      <div id="count">Likes: 0</div>

      <form id="search-form" onsubmit="event.preventDefault(); document.body.dataset.submittedQuery = document.getElementById('q').value;">
        <input id="q" type="text" placeholder="Filter likes" value="stale-value" />
      </form>
      <select id="sort"><option value="recent">Recent</option><option value="top">Top</option></select>
      <iframe id="child-frame" src="/embed-frame" style="width:300px;height:80px;border:1px solid #ccc;"></iframe>
      <a id="blank-link" href="/second" target="_blank">Open Target Blank</a>
      <form id="report" target="_blank" action="/second" method="get"></form>
      <button id="report-btn" type="button" onclick="document.getElementById('report').submit()">Report</button>
      <iframe name="pay" id="pay-frame" style="width:200px;height:40px;"></iframe>
      <form id="pay-form" target="pay" action="/embed-frame" method="get"><button id="pay-submit">Pay</button></form>
      <script>
        // localhost vs 127.0.0.1 makes the named frame cross-origin to the feed page.
        document.getElementById("pay-frame").src = "http://localhost:" + location.port + "/embed-frame";
      </script>
      <div id="shadow-host"></div>
      <script>
        document.getElementById("shadow-host").attachShadow({ mode: "open" }).innerHTML =
          '<form target="_blank" action="/second" method="get"><button id="shadow-submit">Shadow Report</button></form>' +
          '<form target="_blank" action="/second" method="get"><input id="shadow-q" name="q"></form>';
      </script>
      <div style="margin-top:1800px;" id="bottom-marker">Bottom of feed</div>
    </main>
    <script>console.log("BP_FEED_READY");</script>
  </body>
</html>`);
    });

    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const srvPort = (server.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${srvPort}`;

    // Launch throwaway Chrome ONLY with --user-data-dir <tmpdir> --remote-debugging-port 0 --headless=new
    // plus --force-dark-mode so /user-tab starts in dark mode and we prove bp never flips it to light!
    chromeProc = spawn(
      CHROME_BIN,
      [
        `--user-data-dir=${userDataDir}`,
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--force-dark-mode",
        "--enable-features=WebContentsForceDark",
        "--headless=new",
        `${baseUrl}/user-tab?oauth_token=secret_user_tok#private`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    for (let i = 0; i < 300; i++) {
      try {
        const raw = await readFile(join(userDataDir, "DevToolsActivePort"), "utf8");
        const parsed = parseDevToolsActivePort(raw);
        cdpPort = parsed.port;
        cdpWsUrl = parsed.wsUrl;
        break;
      } catch {
        // Wait for Chrome to write DevToolsActivePort
      }
      await sleep(100);
    }
    expect(cdpPort).toBeGreaterThan(0);
    expect(cdpWsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);

    for (let i = 0; i < 100 && (!userTabLoaded || !latestUserTabState); i++) {
      await sleep(50);
    }
    expect(userTabLoaded).toBe(true);
    expect(latestUserTabState).toEqual({ isDark: true, darkFlips: 0 });
  }, 90_000);

  afterAll(async () => {
    await sessionManager.destroyAll().catch(() => {});
    if (chromeProc && chromeProc.exitCode === null) {
      const exited = new Promise<void>((r) => chromeProc!.once("exit", () => r()));
      chromeProc.kill("SIGTERM");
      await Promise.race([exited, sleep(5_000)]);
    }
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
    }
    if (userDataDir) await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    if (userDownloadsDir) await rm(userDownloadsDir, { recursive: true, force: true }).catch(() => {});
    if (outDir) await rm(outDir, { recursive: true, force: true }).catch(() => {});
  });

  it("attaches via DevToolsActivePort, preserves user-tab dark mode & native downloads, blocks foreground popups, drives Page-based commands, and leaves user tabs intact on destroy", async () => {
    const created = await actions.sessionCreate({
      name: "live-chrome",
      type: "real-chrome",
      chromeUserDataDir: userDataDir,
    });
    expect(created.text).toContain(cdpWsUrl);

    // Trigger a download on /user-tab WHILE bp is attached, and verify /user-tab dark mode never flipped!
    triggerUserDownloadOnNextPoll = true;
    let downloadedContent = "";
    for (let i = 0; i < 60; i++) {
      try {
        downloadedContent = await readFile(join(userDownloadsDir, "user-native-download.txt"), "utf8");
        if (downloadedContent === "USER_DOWNLOAD_PRESERVED_OK") break;
      } catch {}
      await sleep(100);
    }
    expect(downloadedContent).toBe("USER_DOWNLOAD_PRESERVED_OK");
    expect(latestUserTabState).toEqual({ isDark: true, darkFlips: 0 });

    const feedUrl = `${baseUrl}/?feed_token=live_tok#section`;
    const nav = await actions.browserNavigate({ session: "live-chrome", url: feedUrl });
    expect(nav.text).toBe(`Navigated to ${feedUrl}`);

    // Inventory URL redaction works on session list while snapshot/eval keep full URL
    const listedSessions = await actions.sessionList();
    expect(listedSessions.text).toContain(`live-chrome (real-chrome, idle `);
    expect(listedSessions.text).toContain(`${baseUrl}/`);
    expect(listedSessions.text).not.toContain("feed_token");
    expect(listedSessions.text).not.toContain("secret_user_tok");

    const fullText = await actions.browserText({ session: "live-chrome" });
    expect(fullText.text).toContain("Liked Posts");
    expect(fullText.text).toContain("Signed-in local Chrome test feed on 127.0.0.1.");

    const snap = await actions.browserSnapshot({ session: "live-chrome" });
    expect(snap.text).toContain(`URL: ${feedUrl}`);
    expect(snap.text).toContain('heading "Liked Posts"');
    expect(snap.text).toContain('button "Like Post"');
    expect(snap.text).toContain('textbox "Filter likes"');

    const s = sessionManager.getOrThrow("live-chrome");
    const likeRef = Object.entries(s.refMap).find(([, v]) => v.role === "button" && v.name === "Like Post");
    const inputRef = Object.entries(s.refMap).find(([, v]) => v.role === "textbox" && v.name === "Filter likes");
    expect(likeRef).toBeDefined();
    expect(inputRef).toBeDefined();

    await actions.browserClick({ session: "live-chrome", selector: `@${likeRef![0]}` });
    const countText = await actions.browserText({ session: "live-chrome", selector: "#count" });
    expect(countText.text).toBe("Likes: 1");

    await actions.browserType({
      session: "live-chrome",
      selector: `@${inputRef![0]}`,
      text: "cdp-background",
      submit: true,
    });
    await actions.browserSelectOption({ session: "live-chrome", selector: "#sort", value: "top" });

    // Cross-frame --frame interaction works via Playwright Page reuse
    await actions.browserClick({
      session: "live-chrome",
      selector: "#frame-btn",
      frame: "#child-frame",
    });
    const frameBtnText = await actions.browserText({
      session: "live-chrome",
      selector: "#frame-btn",
      frame: "#child-frame",
    });
    expect(frameBtnText.text).toBe("FrameClicked");

    const evalState = await actions.browserEvaluate({
      session: "live-chrome",
      script:
        "({ q: document.getElementById('q').value, submitted: document.body.dataset.submittedQuery, sort: document.getElementById('sort').value })",
    });
    expect(evalState.data).toEqual({
      q: "cdp-background",
      submitted: "cdp-background",
      sort: "top",
    });

    // Scroll works directly on bp's background tab
    const scrolled = await actions.browserScroll({ session: "live-chrome", direction: "down", amount: 700 });
    expect((scrolled.data as { scrollY: number }).scrollY).toBe(700);

    // Tab-local prefers-color-scheme emulation works on bp's tab WITHOUT touching /user-tab
    await actions.browserEmulateMedia({ session: "live-chrome", colorScheme: "light" });
    const bpIsLight = await actions.browserEvaluate({
      session: "live-chrome",
      script: "window.matchMedia('(prefers-color-scheme: light)').matches",
    });
    expect(bpIsLight.data).toBe(true);
    await sleep(250);
    expect(latestUserTabState).toEqual({ isDark: true, darkFlips: 0 });
    await actions.browserEmulateMedia({ session: "live-chrome", colorScheme: "system" });

    // Screenshot (viewport + full-page) works on bp's background tab
    const shotPath = join(outDir, "live-chrome.png");
    const shot = await actions.browserTakeScreenshot({
      session: "live-chrome",
      savePath: shotPath,
      fullPage: true,
    });
    expect(shot.text).toContain(shotPath);
    const pngBytes = await readFile(shotPath);
    expect(Array.from(pngBytes.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    // Console & network capture ONLY bp's tabs, never /user-tab's heartbeat/poll traffic
    const consoleOut = await actions.browserConsoleMessages({ session: "live-chrome" });
    expect(consoleOut.text).toContain("BP_FEED_READY");
    expect(consoleOut.text).not.toContain("USER_PRIVATE_CONSOLE");
    expect(consoleOut.text).not.toContain("USER_HEARTBEAT");

    const netOut = await actions.browserNetworkRequests({ session: "live-chrome" });
    expect(netOut.text).toContain(`${baseUrl}/`);
    expect(netOut.text).not.toContain("/user-tab");
    expect(netOut.text).not.toContain("/user-poll");

    // Foreground popup prevention: window.open() returns null and <a target="_blank"> navigates in-place!
    const winOpenResult = await actions.browserEvaluate({
      session: "live-chrome",
      script: "window.open('/second', '_blank', 'popup,width=400,height=300')",
    });
    expect(winOpenResult.data).toBeNull();

    // Native form.submit() on a target="_blank" form fires no submit event; it must still stay in-tab.
    await actions.browserClick({ session: "live-chrome", selector: "#report-btn" });
    await actions.browserWaitFor({ session: "live-chrome", selector: "#bottom-marker", state: "detached" });
    const afterFormSubmitTitle = await actions.browserEvaluate({ session: "live-chrome", script: "document.title" });
    expect(afterFormSubmitTitle.data).toBe("Second Chrome Tab");
    expect((await queryChromeTargets(cdpWsUrl)).filter((t) => t.type === "page")).toHaveLength(2);
    await actions.browserNavigate({ session: "live-chrome", url: feedUrl });

    // window.open with a same-tab target still navigates (only new-tab opens are blocked).
    await actions.browserEvaluate({ session: "live-chrome", script: "void window.open('/second', '_self')" });
    await actions.browserWaitFor({ session: "live-chrome", selector: "#bottom-marker", state: "detached" });
    const afterSelfOpenTitle = await actions.browserEvaluate({ session: "live-chrome", script: "document.title" });
    expect(afterSelfOpenTitle.data).toBe("Second Chrome Tab");
    await actions.browserNavigate({ session: "live-chrome", url: feedUrl });

    // Enter in a button-less form inside a shadow root (implicit submission, no click).
    await actions.browserType({ session: "live-chrome", selector: "#shadow-q", text: "cats", submit: true });
    await actions.browserWaitFor({ session: "live-chrome", selector: "#bottom-marker", state: "detached" });
    const afterShadowEnterTitle = await actions.browserEvaluate({ session: "live-chrome", script: "document.title" });
    expect(afterShadowEnterTitle.data).toBe("Second Chrome Tab");
    expect((await queryChromeTargets(cdpWsUrl)).filter((t) => t.type === "page")).toHaveLength(2);
    await actions.browserNavigate({ session: "live-chrome", url: feedUrl });

    // A form targeting a named cross-origin iframe keeps its target (no rewrite to _self).
    await actions.browserClick({ session: "live-chrome", selector: "#pay-submit" });
    const payTarget = await actions.browserEvaluate({
      session: "live-chrome",
      script: "[document.getElementById('pay-form').target, document.title]",
    });
    expect(payTarget.data).toEqual(["pay", "Local Chrome CDP Feed"]);

    // A native submit button inside a shadow root: its submit event never reaches window.
    await actions.browserClick({ session: "live-chrome", selector: "#shadow-submit" });
    await actions.browserWaitFor({ session: "live-chrome", selector: "#bottom-marker", state: "detached" });
    const afterShadowSubmitTitle = await actions.browserEvaluate({ session: "live-chrome", script: "document.title" });
    expect(afterShadowSubmitTitle.data).toBe("Second Chrome Tab");
    expect((await queryChromeTargets(cdpWsUrl)).filter((t) => t.type === "page")).toHaveLength(2);
    await actions.browserNavigate({ session: "live-chrome", url: feedUrl });

    await actions.browserClick({ session: "live-chrome", selector: "#blank-link" });
    await actions.browserWaitFor({ session: "live-chrome", selector: "h1" });
    const afterBlankClickTitle = await actions.browserEvaluate({
      session: "live-chrome",
      script: "document.title",
    });
    expect(afterBlankClickTitle.data).toBe("Second Chrome Tab");

    // Verify Chrome STILL has only 2 page targets total (/user-tab + bp's 1 background tab)!
    const pageTargetsAfterBlank = (await queryChromeTargets(cdpWsUrl)).filter((t) => t.type === "page");
    expect(pageTargetsAfterBlank).toHaveLength(2);

    // Tabs: lists ONLY bp-owned tabs, supports new/switch/close
    await actions.browserTabs({ session: "live-chrome", action: "new", url: `${baseUrl}/?second_tab=1` });
    const tabs2 = await actions.browserTabs({ session: "live-chrome", action: "list" });
    expect(tabs2.text).toBe(`Tabs (2):\n0: ${baseUrl}/second\n1: ${baseUrl}/ [active]`);
    await actions.browserTabs({ session: "live-chrome", action: "switch", index: 0 });

    // Unsupported commands fail with explicit errors
    await expect(actions.storageSave({ session: "live-chrome", domain: "127.0.0.1" })).rejects.toThrow(
      /not supported for real-chrome/,
    );
    await expect(actions.browserResize({ session: "live-chrome", width: 800, height: 600 })).rejects.toThrow(
      /not supported for real-chrome/,
    );
    await expect(actions.browserDownloads({ session: "live-chrome" })).rejects.toThrow(
      /not supported for real-chrome/,
    );

    // Destroy bp session -> closes ONLY bp's 2 background tabs, leaves Chrome alive, /user-tab intact, and user download preserved!
    await actions.sessionDestroy({ name: "live-chrome" });
    expect(chromeProc?.exitCode).toBeNull();
    expect(await readFile(join(userDownloadsDir, "user-native-download.txt"), "utf8")).toBe(
      "USER_DOWNLOAD_PRESERVED_OK",
    );
    expect(latestUserTabState).toEqual({ isDark: true, darkFlips: 0 });

    const remainingPageUrls = (await queryChromeTargets(cdpWsUrl))
      .filter((t) => t.type === "page")
      .map((t) => t.url);
    expect(remainingPageUrls).toEqual([`${baseUrl}/user-tab?oauth_token=secret_user_tok#private`]);
  }, 60_000);

  it("attaches via explicit --remote-debugging-port and runs bp CLI against an isolated BROWSERPLEX_DIR daemon", async () => {
    const cliEntry = resolve("dist/cli/index.js");
    if (!existsSync(cliEntry)) {
      execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc")], { stdio: "inherit" });
    }
    const daemonDir = await mkdtemp(join(tmpdir(), "bp-real-chrome-cli-"));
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
        "cli-chrome",
        "--browser",
        "real-chrome",
        "--remote-debugging-port",
        String(cdpPort),
      ]);
      expect(created.code).toBe(0);
      expect(created.out).toContain(`ws://127.0.0.1:${cdpPort}/devtools/browser/`);

      const nav = await runBp(["navigate", `${baseUrl}/`, "-s", "cli-chrome"]);
      expect(nav.code).toBe(0);

      const textRes = await runBp(["text", "h1", "-s", "cli-chrome"]);
      expect(textRes.code).toBe(0);
      expect(textRes.out).toBe("Liked Posts");

      const expectedLarge = "CLI-CH-START-" + "m".repeat(204776) + "-CLI-CH-END";
      const largeEval = await runBp([
        "eval",
        "-s",
        "cli-chrome",
        "'CLI-CH-START-' + 'm'.repeat(204776) + '-CLI-CH-END'",
      ]);
      expect(largeEval.code).toBe(0);
      expect(JSON.parse(largeEval.out)).toBe(expectedLarge);
    } finally {
      await runBp(["session", "destroy", "cli-chrome"]).catch(() => {});
      await runBp(["daemon", "stop"]).catch(() => {});
      await rm(daemonDir, { recursive: true, force: true }).catch(() => {});
    }

    expect(chromeProc?.exitCode).toBeNull();
    const remainingPageUrls = (await queryChromeTargets(cdpWsUrl))
      .filter((t) => t.type === "page")
      .map((t) => t.url);
    expect(remainingPageUrls).toEqual([`${baseUrl}/user-tab?oauth_token=secret_user_tok#private`]);
  }, 90_000);
});
