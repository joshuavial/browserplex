/**
 * Live proof that firefox-ext drives Firefox with NO remote-control mode: navigator.webdriver is false
 * and no Firefox process listens on any TCP port, while bp drives a local 127.0.0.1 page.
 *
 * Runs only with FIREFOX_EXT_TEST=1 and FIREFOX_EXT_BIN pointing at a Firefox Developer Edition or
 * Nightly binary (release Firefox refuses unsigned add-ons). Firefox is started headless on a temp
 * profile, WITHOUT --remote-debugging-port / --marionette; web-ext is not used. Firefox on macOS reads
 * native-host and managed-storage manifests only from ~/Library/Application Support/Mozilla (it ignores
 * HOME), so the test builds its own copy of the extension under a TEST-ONLY id and host name: the two
 * manifests it writes there can serve no other extension, and are removed afterwards.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installHost, EXTENSION_ID, NATIVE_HOST_NAME } from "../firefox-ext/install.js";

const RUN = process.env.FIREFOX_EXT_TEST === "1";
const FIREFOX_BIN = process.env.FIREFOX_EXT_BIN ?? "";
const CLI = resolve("dist/cli/index.js");
const TEST_ID = "browserplex-test@browserplex";
const TEST_HOST = "browserplex_test";
const MOZ_DIR =
  process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Mozilla") : join(homedir(), ".mozilla");
const MANAGED_DIR = join(MOZ_DIR, process.platform === "darwin" ? "ManagedStorage" : "managed-storage");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function run(cmd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string; err: string }> {
  return new Promise((res) => {
    execFile(cmd, args, { env, maxBuffer: 32 * 1024 * 1024 }, (e, so, se) =>
      res({ code: (e as { code?: number } | null)?.code ?? 0, out: String(so ?? "").trim(), err: String(se ?? "").trim() }),
    );
  });
}

/** PIDs of a process and all its descendants. */
async function processTree(root: number): Promise<number[]> {
  const { out } = await run("/bin/ps", ["-A", "-o", "pid=,ppid="]);
  const rows = out.split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const tree = [root];
  for (let i = 0; i < tree.length; i++) for (const [pid, ppid] of rows) if (ppid === tree[i]) tree.push(pid);
  return tree;
}

describe.skipIf(!RUN)("firefox-ext live (throwaway profile, no remote port)", () => {
  let base = "";
  let ext = "";
  let hostManifest = "";
  let managedCreated = false;
  let profile = "";
  let env: NodeJS.ProcessEnv = {};
  let firefox: ChildProcess | undefined;
  let server: http.Server | undefined;
  let url = "";

  const bp = (...args: string[]) => run("node", [CLI, ...args], env);
  const bpJson = async (...args: string[]) => {
    const r = await bp(...args, "--json");
    if (r.code !== 0) throw new Error(`bp ${args.join(" ")} failed: ${r.err || r.out}`);
    return JSON.parse(r.out);
  };

  beforeAll(async () => {
    if (!FIREFOX_BIN) throw new Error("set FIREFOX_EXT_BIN to a Firefox Developer Edition or Nightly binary");
    await fs.access(FIREFOX_BIN);
    base = await fs.mkdtemp(join(tmpdir(), "bp-ffext-base-"));
    ext = await fs.mkdtemp(join(tmpdir(), "bp-ffext-xpi-"));
    profile = await fs.mkdtemp(join(tmpdir(), "bp-ffext-profile-"));
    env = { ...process.env, BROWSERPLEX_DIR: base, BROWSERPLEX_IDLE_MS: "0" };

    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.url?.startsWith("/second")) {
        res.end("<!doctype html><title>Second</title><h1>Second page</h1>");
        return;
      }
      res.end(`<!doctype html><html><head><title>Local Ext Page</title></head>
<body style="height:4000px">
  <h1>Hello firefox-ext</h1>
  <button id="b" onclick="document.getElementById('n').textContent = String(Number(document.getElementById('n').textContent) + 1)">Bump</button>
  <span id="n">0</span>
  <form id="f" onsubmit="event.preventDefault(); document.body.dataset.submitted = document.getElementById('q').value">
    <input id="q" aria-label="Query">
  </form>
  <a href="/second">Second link</a>
  <script>document.body.dataset.webdriver = String(navigator.webdriver);</script>
</body></html>`);
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;

    // Test copy of the shipped extension source, with only its id and native host name swapped.
    const manifest = (await fs.readFile(resolve("firefox-ext/manifest.json"), "utf8")).replace(EXTENSION_ID, TEST_ID);
    const background = (await fs.readFile(resolve("firefox-ext/background.js"), "utf8")).replace(
      `const HOST = "${NATIVE_HOST_NAME}";`,
      `const HOST = "${TEST_HOST}";`,
    );
    expect(manifest).toContain(TEST_ID);
    expect(background).toContain(TEST_HOST);
    await fs.writeFile(join(ext, "manifest.json"), manifest);
    await fs.writeFile(join(ext, "background.js"), background);
    await fs.mkdir(join(profile, "extensions"));
    const zip = await run("/usr/bin/zip", ["-qjX", join(profile, "extensions", `${TEST_ID}.xpi`), join(ext, "manifest.json"), join(ext, "background.js")]);
    if (zip.code !== 0) throw new Error(zip.err);

    hostManifest = (
      await installHost({ baseDir: base, hostJs: resolve("dist/firefox-ext/host.js"), hostName: TEST_HOST, extensionId: TEST_ID })
    ).manifest;
    managedCreated = !(await fs.stat(MANAGED_DIR).then(() => true, () => false));
    await fs.mkdir(MANAGED_DIR, { recursive: true });
    // Turns control on without a toolbar click (headless has no toolbar).
    await fs.writeFile(
      join(MANAGED_DIR, `${TEST_ID}.json`),
      JSON.stringify({ name: TEST_ID, description: "bp live test", type: "storage", data: { enabled: true } }),
    );
    await fs.writeFile(
      join(profile, "user.js"),
      [
        'user_pref("xpinstall.signatures.required", false);',
        'user_pref("extensions.autoDisableScopes", 0);',
        'user_pref("extensions.enabledScopes", 15);',
        'user_pref("browser.shell.checkDefaultBrowser", false);',
        'user_pref("browser.startup.homepage_override.mstone", "ignore");',
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
        'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
        'user_pref("app.update.enabled", false);',
        'user_pref("extensions.update.enabled", false);',
        'user_pref("browser.startup.page", 0);',
      ].join("\n") + "\n",
    );

    firefox = spawn(FIREFOX_BIN, ["-headless", "-no-remote", "-profile", profile], {
      env: { ...process.env, MOZ_HEADLESS: "1" },
      stdio: "ignore",
    });

    // The extension connects through the native host once Firefox is up; session create waits for it.
    const deadline = Date.now() + 60_000;
    let last = "";
    while (Date.now() < deadline) {
      const r = await bp("session", "create", "ext", "-b", "firefox-ext");
      if (r.code === 0) return;
      last = r.err || r.out;
      await sleep(1_000);
    }
    throw new Error(`firefox-ext never connected: ${last}`);
  }, 90_000);

  afterAll(async () => {
    await bp("daemon", "stop").catch(() => {});
    firefox?.kill("SIGTERM");
    await new Promise<void>((r) => server?.close(() => r()) ?? r());
    await sleep(500);
    if (hostManifest) await fs.rm(hostManifest, { force: true });
    await fs.rm(join(MANAGED_DIR, `${TEST_ID}.json`), { force: true });
    if (managedCreated) await fs.rmdir(MANAGED_DIR).catch(() => {});
    for (const d of [base, ext, profile]) if (d) await fs.rm(d, { recursive: true, force: true });
  });

  it("drives a 127.0.0.1 page with navigator.webdriver false and no TCP listener", async () => {
    await bpJson("navigate", url, "-s", "ext");

    // Content-script world and page world both see a non-automated browser.
    expect((await bpJson("eval", "navigator.webdriver", "-s", "ext")).data).toBe(false);
    expect((await bpJson("eval", "document.body.dataset.webdriver", "-s", "ext")).data).toBe("false");

    const ports = await run("/usr/sbin/lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", (await processTree(firefox!.pid!)).join(",")]);
    expect(ports.out).toBe("");

    expect((await bpJson("text", "-s", "ext")).text).toContain("Hello firefox-ext");

    const snap = await bpJson("snapshot", "--interactive", "-s", "ext");
    const ref = /button "Bump" \[ref=(e\d+)\]/.exec(snap.text)?.[1];
    expect(ref).toBeTruthy();
    await bpJson("click", `@${ref}`, "-s", "ext");
    expect((await bpJson("text", "#n", "-s", "ext")).text).toBe("1");

    await bpJson("type", "#q", "hello", "--submit", "-s", "ext");
    expect((await bpJson("eval", "document.body.dataset.submitted", "-s", "ext")).data).toBe("hello");
    await bpJson("press", "Escape", "-s", "ext");

    const scrolled = await bpJson("scroll", "down", "--amount", "700", "-s", "ext");
    expect(scrolled.data.scrollY).toBeGreaterThan(0);

    const shot = join(base, "shot.png");
    await bpJson("screenshot", "-o", shot, "-s", "ext");
    expect((await fs.readFile(shot)).subarray(1, 4).toString()).toBe("PNG");

    await bpJson("tabs", "new", "--url", `${url}second`, "-s", "ext");
    const tabs = await bpJson("tabs", "-s", "ext");
    expect(tabs.data).toHaveLength(2);
    expect(tabs.data.every((t: { owned: boolean }) => t.owned)).toBe(true);
    await bpJson("tabs", "close", "-s", "ext");

    await bpJson("back", "-s", "ext").catch(() => {});
    await bpJson("session", "destroy", "ext");
  }, 120_000);
});
