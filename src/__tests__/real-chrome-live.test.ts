import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as actions from "../core/actions.js";
import { parseDevToolsActivePort } from "../core/real-chrome.js";
import { sessionManager } from "../core/sessions.js";

const RUN_LIVE = process.env.REAL_CHROME_TEST === "1";
const CHROME_BIN =
  process.env.CHROME_BIN ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Inspected Info.plist only: Chrome 158.0.8127.108, bundle 8127.108,
// SCM 5ff9b21a37fbc784561076fb23670ae4694bb605-refs/branch-heads/8127@{#2964}.
// components/os_crypt/sync is absent at that revision.
// --use-mock-keychain is read by async KeychainKeyProvider::GetKeyTask, which
// builds a local FakeKeychainV2 for KeychainPassword. It does not replace
// KeychainV2::GetInstance() for other callers. GetPassword uses
// FindGenericPassword, then AddGenericPassword only on errSecItemNotFound.
// Those two FakeKeychainV2 methods stay in memory and do not call SecItem.
// FakeKeychainV2::KeyCreateRandomKey still calls SecKeyCreateRandomKey after
// forcing kSecAttrIsPermanent false and removing token, access-group,
// access-control, and authentication-context attributes. GetKeyTask does not
// call KeyCreateRandomKey. The switch is not evidence for other startup paths.
const MOCK_KEYCHAIN_SWITCH = "--use-mock-keychain";
const INSPECTED_CHROME_BUILD = {
  CFBundleShortVersionString: "158.0.8127.108",
  CFBundleVersion: "8127.108",
  KSVersion: "158.0.8127.108",
  SCMRevision: "5ff9b21a37fbc784561076fb23670ae4694bb605-refs/branch-heads/8127@{#2964}",
} as const;

function readPlistKey(plistPath: string, key: string): string {
  try {
    return execFileSync("/usr/bin/plutil", ["-extract", key, "raw", plistPath], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    }).trim();
  } catch {
    throw new Error(`Chrome fixture refuses to start: cannot read ${key} from the app Info.plist`);
  }
}

function assertInspectedChromeBuild(chromeBin: string): void {
  const plistPath = resolve(dirname(chromeBin), "../Info.plist");
  const mismatches: string[] = [];
  for (const key of Object.keys(INSPECTED_CHROME_BUILD) as Array<keyof typeof INSPECTED_CHROME_BUILD>) {
    const actual = readPlistKey(plistPath, key);
    if (actual !== INSPECTED_CHROME_BUILD[key]) mismatches.push(`${key}=${actual}`);
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Chrome fixture refuses to start: installed build does not match the inspected 158.0.8127.108 pin (${mismatches.join(", ")})`,
    );
  }
}

function distCliIsCurrent(cliEntry: string): boolean {
  if (!existsSync(cliEntry)) return false;
  const built = statSync(cliEntry).mtimeMs;
  for (const rel of ["src/cli/commands.ts", "src/cli/index.ts", "src/core/sessions.ts", "src/core/real-chrome.ts"]) {
    if (statSync(rel).mtimeMs > built) return false;
  }
  return true;
}

function ownedChromeEnv(home: string, temp: string, browserplexDir: string): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    TMPDIR: temp,
    BROWSERPLEX_DIR: browserplexDir,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
}

function ownedNodeEnv(home: string, temp: string, browserplexDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...ownedChromeEnv(home, temp, browserplexDir),
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    ...extra,
  };
}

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
  let privateRoot = "";
  let privateHome = "";
  let privateTmp = "";
  let browserplexDir = "";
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
    assertInspectedChromeBuild(CHROME_BIN);
    privateRoot = await mkdtemp(join(tmpdir(), "bp-rc-"));
    privateHome = join(privateRoot, "home");
    privateTmp = join(privateRoot, "tmp");
    browserplexDir = join(privateRoot, "browserplex");
    userDataDir = join(privateRoot, "profile");
    userDownloadsDir = join(privateRoot, "downloads");
    outDir = join(privateRoot, "shots");
    await mkdir(privateHome, { recursive: true });
    await mkdir(privateTmp, { recursive: true });
    await mkdir(browserplexDir, { recursive: true });
    await mkdir(userDownloadsDir, { recursive: true });
    await mkdir(outDir, { recursive: true });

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
      <form id="mutate-target" action="/second" method="get" onsubmit="this.target='_blank'">
        <button id="mutate-submit" type="submit">Mutate Target</button>
      </form>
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
          '<form target="_blank" action="/second" method="get"><input id="shadow-q" name="q"></form>' +
          '<form id="shadow-mutate" action="/second" method="get" onsubmit="this.target=\\'_blank\\'"><button id="shadow-mutate-submit" type="submit">Shadow Mutate</button></form>';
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

    // A throwaway profile and headless mode do not select the mock keychain.
    // Chrome 158's async password path reads --use-mock-keychain at process start.
    const chromeArgs = [
      MOCK_KEYCHAIN_SWITCH,
      `--user-data-dir=${userDataDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--force-dark-mode",
      "--enable-features=WebContentsForceDark",
      "--headless=new",
      `${baseUrl}/user-tab?oauth_token=secret_user_tok#private`,
    ];
    const chromeEnv = ownedChromeEnv(privateHome, privateTmp, browserplexDir);
    const chromeEnvKeys = Object.keys(chromeEnv).sort().join(",");
    if (
      chromeArgs[0] !== MOCK_KEYCHAIN_SWITCH ||
      chromeEnv.PATH !== "/usr/bin:/bin:/usr/sbin:/sbin" ||
      chromeEnv.HOME !== privateHome ||
      chromeEnv.TMPDIR !== privateTmp ||
      chromeEnv.BROWSERPLEX_DIR !== browserplexDir ||
      chromeEnvKeys !== "BROWSERPLEX_DIR,HOME,LANG,LC_ALL,PATH,TMPDIR"
    ) {
      throw new Error("Chrome fixture refuses to start without the mock keychain switch and private allowlist");
    }
    chromeProc = spawn(CHROME_BIN, chromeArgs, {
      env: chromeEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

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

  it("keeps an onsubmit handler that sets the form target to _blank inside the owned tab", async () => {
    const created = await actions.sessionCreate({
      name: "mutate-chrome",
      type: "real-chrome",
      chromeUserDataDir: userDataDir,
    });
    expect(created.text).toContain(cdpWsUrl);
    try {
      const feedUrl = `${baseUrl}/?feed_token=mutate_tok`;
      await actions.browserNavigate({ session: "mutate-chrome", url: feedUrl });
      await actions.browserClick({ session: "mutate-chrome", selector: "#mutate-submit" });

      let title = "";
      let pageCount = 0;
      for (let i = 0; i < 30; i++) {
        title = String(
          (await actions.browserEvaluate({ session: "mutate-chrome", script: "document.title" })).data ?? "",
        );
        pageCount = (await queryChromeTargets(cdpWsUrl)).filter((t) => t.type === "page").length;
        if (title === "Second Chrome Tab" && pageCount === 2) break;
        await sleep(100);
      }

      // The handler runs after the capture-phase guard. Submission must still land in this
      // tab, and Chrome must not gain a third page target (user tab + one owned tab).
      expect(pageCount).toBe(2);
      expect(title).toBe("Second Chrome Tab");

      await actions.browserNavigate({ session: "mutate-chrome", url: feedUrl });
      await actions.browserClick({ session: "mutate-chrome", selector: "#shadow-mutate-submit" });
      title = "";
      pageCount = 0;
      for (let i = 0; i < 30; i++) {
        title = String(
          (await actions.browserEvaluate({ session: "mutate-chrome", script: "document.title" })).data ?? "",
        );
        pageCount = (await queryChromeTargets(cdpWsUrl)).filter((t) => t.type === "page").length;
        if (title === "Second Chrome Tab" && pageCount === 2) break;
        await sleep(100);
      }
      expect(pageCount).toBe(2);
      expect(title).toBe("Second Chrome Tab");
    } finally {
      await actions.sessionDestroy({ name: "mutate-chrome" }).catch(() => {});
    }
  }, 60_000);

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
    if (privateRoot) await rm(privateRoot, { recursive: true, force: true }).catch(() => {});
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
    if (!distCliIsCurrent(cliEntry)) {
      const tscEnv = ownedNodeEnv(privateHome, privateTmp, browserplexDir);
      if (
        tscEnv.HOME !== privateHome ||
        tscEnv.TMPDIR !== privateTmp ||
        tscEnv.BROWSERPLEX_DIR !== browserplexDir ||
        Object.keys(tscEnv).sort().join(",") !== "BROWSERPLEX_DIR,HOME,LANG,LC_ALL,PATH,TMPDIR"
      ) {
        throw new Error("tsc fixture refuses to start outside the private allowlist");
      }
      execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc")], {
        stdio: "inherit",
        env: tscEnv,
      });
    }
    // macOS unix socket paths must fit in sockaddr_un (104 bytes, including NUL).
    const daemonDir = await mkdtemp(join(privateRoot, "c-"));
    const daemonSock = join(daemonDir, "daemon.sock");
    const cliEnv = ownedNodeEnv(privateHome, privateTmp, daemonDir, { BROWSERPLEX_IDLE_MS: "0" });
    if (
      cliEnv.HOME !== privateHome ||
      cliEnv.TMPDIR !== privateTmp ||
      cliEnv.BROWSERPLEX_DIR !== daemonDir ||
      !daemonDir.startsWith(privateRoot) ||
      daemonDir.startsWith(privateHome) ||
      Buffer.byteLength(daemonSock) > 103 ||
      Object.keys(cliEnv).sort().join(",") !== "BROWSERPLEX_DIR,BROWSERPLEX_IDLE_MS,HOME,LANG,LC_ALL,PATH,TMPDIR"
    ) {
      throw new Error("CLI fixture refuses to start outside the private allowlist");
    }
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
        "--chrome-user-data-dir",
        userDataDir,
      ]);
      expect(created.code, created.err || created.out).toBe(0);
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
