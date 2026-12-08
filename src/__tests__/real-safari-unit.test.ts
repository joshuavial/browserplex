import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import * as actions from "../core/actions.js";
import { findOrphans, updateLedger, type ProcInfo } from "../core/reaper.js";
import {
  allocateLoopbackPort,
  connectRealSafari,
  formatSafariSessionError,
  protectedRealSafariPids,
  resetRealSafariSpawnClaim,
  safariDriverArgs,
  safariListenerIsPid,
  safariSetupHint,
  validateLoopbackHttpBase,
  type OwnedSafariDriver,
} from "../core/real-safari.js";

const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";
const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l2f5WQAAAABJRU5ErkJggg==";

interface Recorded {
  method: string;
  path: string;
  body?: unknown;
}

const servers: Server[] = [];

afterEach(async () => {
  protectedRealSafariPids.clear();
  resetRealSafariSpawnClaim();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve(address.port);
    });
  });
}

function json(res: import("node:http").ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify({ value });
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

async function startFakeSafari() {
  const recorded: Recorded[] = [];
  let url = "about:blank";
  const history = ["about:blank"];
  let clicked = 0;
  let typed = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "/";
      let body: unknown;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw) body = JSON.parse(raw);
      recorded.push({ method: req.method ?? "", path, body });
      if (path === "/status") return json(res, 200, { ready: true, message: "ok" });
      if (req.method === "POST" && path === "/session") {
        return json(res, 200, { sessionId: "sess_1", capabilities: { browserName: "Safari" } });
      }
      if (req.method === "DELETE" && path === "/session/sess_1") return json(res, 200, null);
      if (path === "/session/sess_1/timeouts") return json(res, 200, null);
      if (path === "/session/sess_1/url" && req.method === "POST") {
        url = String((body as { url?: string }).url);
        history.push(url);
        return json(res, 200, null);
      }
      if (path === "/session/sess_1/url" && req.method === "GET") return json(res, 200, url);
      if (path === "/session/sess_1/back") {
        history.pop();
        url = history[history.length - 1] ?? "about:blank";
        return json(res, 200, null);
      }
      if (path === "/session/sess_1/title") return json(res, 200, "Example");
      if (path === "/session/sess_1/execute/sync") {
        const script = String((body as { script?: string }).script);
        // Snapshot contains innerText and querySelector. Match it before those shorter scripts.
        if (script.includes("const options")) {
          return json(res, 200, {
            title: "Example",
            url,
            tree: '- link "One" [ref=e1]',
            refs: [{ ref: "e1", role: "link", name: "One", nth: 0, css: "a#one" }],
          });
        }
        if (script.includes("innerText")) return json(res, 200, "likes one\nlikes two");
        if (script.includes("scrollX")) return json(res, 200, { scrollX: 0, scrollY: 240 });
        if (script.includes("querySelector")) return json(res, 200, "visible");
        if (script.includes("readyState")) return json(res, 200, "complete");
        return json(res, 200, null);
      }
      if (path === "/session/sess_1/execute/async") return json(res, 200, 2);
      if (path === "/session/sess_1/element" && req.method === "POST") {
        return json(res, 200, { [ELEMENT_KEY]: "el_1" });
      }
      if (path === "/session/sess_1/element/el_1/text") return json(res, 200, "likes one");
      if (path === "/session/sess_1/element/el_1/click") {
        clicked += 1;
        return json(res, 200, null);
      }
      if (path === "/session/sess_1/element/el_1/clear") return json(res, 200, null);
      if (path === "/session/sess_1/element/el_1/value") {
        typed = String((body as { text?: string }).text);
        return json(res, 200, null);
      }
      if (path === "/session/sess_1/screenshot") return json(res, 200, ONE_PIXEL_PNG_B64);
      if (path === "/session/sess_1/actions") return json(res, 200, null);
      if (path === "/session/sess_1/window/handles") return json(res, 200, ["winA", "winB"]);
      if (path === "/session/sess_1/window" && req.method === "GET") return json(res, 200, "winA");
      if (path === "/session/sess_1/window" && req.method === "POST") return json(res, 200, null);
      if (path === "/session/sess_1/window" && req.method === "DELETE") return json(res, 200, ["winA"]);
      if (path === "/session/sess_1/window/rect") return json(res, 200, { width: 800, height: 600 });
      json(res, 404, { error: "unknown command", message: path });
    });
  });
  const port = await listen(server);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    recorded,
    clicks: () => clicked,
    typed: () => typed,
  };
}

function fakeDriver(pid: number, killLog: string[]): OwnedSafariDriver & { markExited: (code?: number) => void } {
  let dead = false;
  let code: number | null = null;
  let resolveExit: (value: number | null) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });
  return {
    pid,
    hasExited: () => dead,
    exitCode: () => code,
    exited,
    markExited(exitCode = 1) {
      if (dead) return;
      dead = true;
      code = exitCode;
      resolveExit(exitCode);
    },
    async kill() {
      killLog.push(`kill ${pid}`);
      if (!dead) {
        dead = true;
        code = 0;
        resolveExit(0);
      }
    },
  };
}

describe("real-safari loopback WebDriver", () => {
  it("accepts only an http://127.0.0.1 base with no path, query, or userinfo", () => {
    expect(validateLoopbackHttpBase("http://127.0.0.1:4444")).toBe("http://127.0.0.1:4444");
    expect(validateLoopbackHttpBase("http://127.0.0.1:4444/")).toBe("http://127.0.0.1:4444");
    expect(() => validateLoopbackHttpBase("http://localhost:4444")).toThrow(/127\.0\.0\.1/);
    expect(() => validateLoopbackHttpBase("http://[::1]:4444")).toThrow(/127\.0\.0\.1/);
    expect(() => validateLoopbackHttpBase("https://127.0.0.1:4444")).toThrow(/http:/);
    expect(() => validateLoopbackHttpBase("http://user:secret@127.0.0.1:4444")).toThrow(/userinfo/);
    expect(() => validateLoopbackHttpBase("http://127.0.0.1:4444/session")).toThrow(/base path/);
    expect(() => validateLoopbackHttpBase("http://127.0.0.1:4444/?x=1")).toThrow(/query/);
  });

  it("builds safaridriver argv with --port only and rejects port 0", () => {
    expect(safariDriverArgs(48231)).toEqual(["--port", "48231"]);
    expect(safariDriverArgs(48231).join(" ")).not.toMatch(/enable|mcp|bidi|diagnose/);
    expect(() => safariDriverArgs(0)).toThrow(/Port 0/);
    expect(() => safariDriverArgs(65536)).toThrow(/1 to 65535/);
  });

  it("describes a remote-automation refusal without claiming bp enabled it", () => {
    const text = formatSafariSessionError("Could not create a session: remote automation is not allowed", "likes");
    expect(text).toContain("remote automation is not allowed");
    expect(text).toContain("did not run safaridriver --enable");
    expect(text).toContain("bp session create likes --browser real-safari");
    expect(safariSetupHint()).toContain("Develop > Allow Remote Automation");
  });

  it("drives navigate, snapshot refs, click, type, screenshot, and tabs over loopback", async () => {
    const fake = await startFakeSafari();
    const session = await connectRealSafari({ baseUrl: fake.baseUrl, sessionName: "likes" });
    expect(session.ownedPid).toBeUndefined();
    expect(protectedRealSafariPids.size).toBe(0);
    const nav = await session.navigate("https://example.com/likes?code=secret");
    expect(nav.url).toBe("https://example.com/likes?code=secret");
    const text = await session.getText();
    expect(text.text).toContain("likes one");
    const shot = await session.snapshot();
    expect(shot.refs.e1).toMatchObject({ role: "link", name: "One" });
    await session.click("@e1", shot.refs);
    expect(fake.clicks()).toBe(1);
    await session.type("#q", "hello", false, {});
    expect(fake.typed()).toBe("hello");
    const clearAt = fake.recorded.findIndex((call) => call.method === "POST" && call.path.endsWith("/clear"));
    const valueAt = fake.recorded.findIndex((call) => call.method === "POST" && call.path.endsWith("/value"));
    expect(clearAt).toBeGreaterThanOrEqual(0);
    expect(valueAt).toBeGreaterThan(clearAt);
    const png = await session.screenshot();
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    await expect(session.screenshot({ fullPage: true })).rejects.toThrow(/fullPage screenshots are not supported/);
    const tabs = await session.tabs({ action: "list" });
    expect(tabs.data?.[0]?.url).toBe("https://example.com/likes");
    expect(tabs.text).not.toContain("code=secret");
    await expect(session.tabs({ action: "new" })).rejects.toThrow(/tabs new is not supported/);
    expect(await session.evaluate("1+1")).toBe(2);
    const scrolled = await session.scroll({ direction: "down", amount: 240 });
    expect(scrolled).toMatchObject({ deltaY: 240, scrollY: 240 });
    await session.resize(800, 600);
    await session.close();
    expect(fake.recorded.some((call) => call.method === "DELETE" && call.path === "/session/sess_1")).toBe(true);
    const newSession = fake.recorded.find((call) => call.method === "POST" && call.path === "/session");
    expect(JSON.stringify(newSession?.body)).toContain('"browserName":"safari"');
    expect(JSON.stringify(newSession?.body)).not.toContain("safari:useSimulator");
    const scripts = fake.recorded.filter((call) => String(call.path).includes("execute"));
    for (const call of scripts) {
      const script = String((call.body as { script?: string }).script);
      expect(() => new Function(script)).not.toThrow();
    }
  });

  it("spawns only an owned driver, protects its pid from the reaper, and kills that pid on failure", async () => {
    const fake = await startFakeSafari();
    const killLog: string[] = [];
    const port = Number(new URL(fake.baseUrl).port);
    const session = await connectRealSafari(
      { port, sessionName: "owned" },
      { spawnDriver: () => fakeDriver(4242, killLog), confirmListener: async () => true },
    );
    expect(session.ownedPid).toBe(4242);
    expect(protectedRealSafariPids.has(4242)).toBe(true);
    const started = "Thu Dec 10 00:00:00 2026";
    const safariStarted = "Thu Dec 10 00:00:01 2026";
    const procs: ProcInfo[] = [
      { pid: 4242, ppid: process.pid, started, command: "safaridriver --port 1" },
      { pid: 5252, ppid: 4242, started: safariStarted, command: "Safari" },
    ];
    const ledger = updateLedger([], procs, process.pid, new Date(), protectedRealSafariPids);
    expect(ledger.map((entry) => entry.pid)).not.toContain(4242);
    expect(findOrphans(ledger, procs, process.pid, false, protectedRealSafariPids).map((proc) => proc.pid)).not.toContain(4242);
    await session.close();
    expect(killLog).toEqual(["kill 4242"]);
    expect(protectedRealSafariPids.has(4242)).toBe(false);

    const refused = createServer((req, res) => {
      if (req.url === "/status") {
        json(res, 200, { ready: true, message: "ok" });
        return;
      }
      json(res, 500, {
        error: "session not created",
        message: "Could not create a session: remote automation is not allowed",
      });
    });
    const refusedPort = await listen(refused);
    const failLog: string[] = [];
    await expect(
      connectRealSafari(
        { port: refusedPort, sessionName: "blocked" },
        { spawnDriver: () => fakeDriver(4343, failLog), confirmListener: async () => true },
      ),
    ).rejects.toThrow(/did not run safaridriver --enable/);
    expect(failLog).toEqual(["kill 4343"]);
    expect(protectedRealSafariPids.has(4343)).toBe(false);
  });

  it("refuses redirects and oversized WebDriver responses", async () => {
    const redirect = createServer((_req, res) => {
      res.writeHead(302, { location: "http://127.0.0.1:9/" });
      res.end();
    });
    const redirectPort = await listen(redirect);
    await expect(connectRealSafari({ baseUrl: `http://127.0.0.1:${redirectPort}` })).rejects.toThrow(/redirect/i);

    const huge = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: { ready: true, message: "x".repeat(200) } }));
    });
    const hugePort = await listen(huge);
    await expect(
      connectRealSafari({ baseUrl: `http://127.0.0.1:${hugePort}`, maxResponseBytes: 64 }),
    ).rejects.toThrow(/exceeded 64 bytes/);
  });

  it("times out a WebDriver command that never answers", async () => {
    const hung = createServer(() => {
      /* leave the socket open until the client aborts */
    });
    const port = await listen(hung);
    await expect(
      connectRealSafari({ baseUrl: `http://127.0.0.1:${port}`, startupTimeoutMs: 300, commandTimeoutMs: 200 }),
    ).rejects.toThrow(/timed out after 300ms/);
  });

  it("creates a session through bp actions, redacts list URLs, and rejects storage, upload, and iframes", async () => {
    const fake = await startFakeSafari();
    try {
      const created = await actions.sessionCreate({ name: "sf", type: "real-safari", baseUrl: fake.baseUrl });
      expect(created.text).toContain("does not enable remote automation");
      await actions.browserNavigate({ session: "sf", url: "https://example.com/likes?token=secret" });
      const listed = await actions.sessionList();
      expect(listed.text).toContain("sf (real-safari");
      expect(listed.text).toContain("https://example.com/likes");
      expect(listed.text).not.toContain("token=secret");
      await expect(actions.storageSave({ session: "sf", domain: "example.com" })).rejects.toThrow(
        /storage_save is not supported for real-safari/,
      );
      await expect(actions.storageLoad({ name: "sf2", domain: "example.com", type: "real-safari" })).rejects.toThrow(
        /storage_load is not supported for real-safari/,
      );
      await expect(actions.browserFileUpload({ session: "sf", selector: "input", files: ["/tmp/x"] })).rejects.toThrow(
        /not supported for real-safari/,
      );
      await expect(actions.browserClick({ session: "sf", selector: "#a", frame: "iframe" })).rejects.toThrow(/iframe/);
      await expect(actions.browserTabs({ session: "sf", action: "new" })).rejects.toThrow(/tabs new is not supported/);
    } finally {
      await actions.sessionDestroy({ name: "sf" }).catch(() => undefined);
    }
  });

  it("refuses a second real-safari session without opening another driver", async () => {
    const fake = await startFakeSafari();
    const posts = () => fake.recorded.filter((call) => call.method === "POST" && call.path === "/session").length;
    try {
      await actions.sessionCreate({ name: "sf-a", type: "real-safari", baseUrl: fake.baseUrl });
      expect(posts()).toBe(1);
      await expect(
        actions.sessionCreate({ name: "sf-b", type: "real-safari", baseUrl: fake.baseUrl }),
      ).rejects.toThrow(/will not start or attach another safaridriver/);
      expect(posts()).toBe(1);
    } finally {
      await actions.sessionDestroy({ name: "sf-a" }).catch(() => undefined);
      await actions.sessionDestroy({ name: "sf-b" }).catch(() => undefined);
    }
  });

  it("can allocate a loopback port without contacting Safari", async () => {
    const port = await allocateLoopbackPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThanOrEqual(65535);
  });

  it("does not attach when the spawned driver exits while another server answers /status", async () => {
    const recorded: Recorded[] = [];
    let markExited: (code?: number) => void = () => {};
    const server = createServer((req, res) => {
      recorded.push({ method: req.method ?? "", path: req.url ?? "/" });
      if (req.url === "/status") {
        markExited(1);
        return json(res, 200, { ready: true, message: "other driver" });
      }
      return json(res, 200, { sessionId: "other" });
    });
    const port = await listen(server);
    const killLog: string[] = [];
    await expect(
      connectRealSafari(
        { port, startupTimeoutMs: 1_000, sessionName: "busy" },
        {
          spawnDriver: () => {
            const driver = fakeDriver(6161, killLog);
            markExited = driver.markExited;
            return driver;
          },
        },
      ),
    ).rejects.toThrow(/will not attach to another driver/);
    expect(recorded.some((call) => call.method === "POST" && call.path === "/session")).toBe(false);
    expect(killLog).toEqual(["kill 6161"]);
    expect(protectedRealSafariPids.size).toBe(0);
  });

  it("does not attach when /status is ready but the spawned pid is still alive and is not the listener", async () => {
    const recorded: Recorded[] = [];
    const server = createServer((req, res) => {
      recorded.push({ method: req.method ?? "", path: req.url ?? "/" });
      if (req.url === "/status") return json(res, 200, { ready: true, message: "other driver" });
      return json(res, 200, { sessionId: "other" });
    });
    const port = await listen(server);
    const killLog: string[] = [];
    await expect(safariListenerIsPid(port, process.pid)).resolves.toBe(true);
    await expect(
      connectRealSafari(
        { port, startupTimeoutMs: 1_000, sessionName: "foreign" },
        { spawnDriver: () => fakeDriver(6162, killLog) },
      ),
    ).rejects.toThrow(/will not attach to another driver/);
    expect(recorded.some((call) => call.method === "POST" && call.path === "/session")).toBe(false);
    expect(killLog).toEqual(["kill 6162"]);
    expect(protectedRealSafariPids.size).toBe(0);
  });

  it("claims the safaridriver spawn before the port allocation await", async () => {
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const spawns: number[] = [];
    const first = connectRealSafari(
      { startupTimeoutMs: 300 },
      {
        allocatePort: async () => {
          await gate;
          return 1;
        },
        spawnDriver: (_bin, port) => {
          spawns.push(port);
          return fakeDriver(5151, []);
        },
      },
    );
    const second = connectRealSafari(
      { port: 2, startupTimeoutMs: 300 },
      {
        spawnDriver: () => {
          spawns.push(2);
          return fakeDriver(5252, []);
        },
      },
    );
    await expect(second).rejects.toThrow(/will not start or attach another safaridriver/);
    expect(spawns).toEqual([]);
    releaseGate();
    await expect(first).rejects.toThrow();
    expect(spawns).toEqual([1]);
    expect(protectedRealSafariPids.size).toBe(0);
  });

  it("rejects --relaunch for real-safari before creating a session", async () => {
    const fake = await startFakeSafari();
    await expect(
      actions.sessionCreate({ name: "sf-re", type: "real-safari", baseUrl: fake.baseUrl, relaunch: true }),
    ).rejects.toThrow(/--relaunch is not supported for real-safari/);
    expect(fake.recorded.some((call) => call.method === "POST" && call.path === "/session")).toBe(false);
  });

  it("returns an HTTP 200 script value that has an error field", async () => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const path = req.url ?? "/";
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as { args?: unknown[] }) : undefined;
        if (path === "/status") return json(res, 200, { ready: true });
        if (req.method === "POST" && path === "/session") return json(res, 200, { sessionId: "sess_err" });
        if (path === "/session/sess_err/execute/async") {
          const args = JSON.stringify(body?.args ?? []);
          if (args.includes("FAIL500")) return json(res, 500, { error: "javascript error", message: "boom" });
          return json(res, 200, { error: "user result" });
        }
        if (req.method === "DELETE" && path === "/session/sess_err") return json(res, 200, null);
        return json(res, 404, { error: "unknown command", message: path });
      });
    });
    const port = await listen(server);
    const session = await connectRealSafari({ baseUrl: `http://127.0.0.1:${port}` });
    await expect(session.evaluate("({ error: 'user result' })")).resolves.toEqual({ error: "user result" });
    await expect(session.evaluate("FAIL500")).rejects.toThrow(/boom/);
    await session.close();
  });

  it("scrolls the element when a selector is given", async () => {
    const scripts: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const path = req.url ?? "/";
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as { script?: string }) : undefined;
        if (req.method === "POST" && path === "/session") return json(res, 200, { sessionId: "sess_scroll" });
        if (path === "/session/sess_scroll/element" && req.method === "POST") {
          return json(res, 200, { [ELEMENT_KEY]: "el_pane" });
        }
        if (path === "/session/sess_scroll/execute/sync") {
          const script = String(body?.script ?? "");
          scripts.push(script);
          if (script.includes("el.scrollBy")) return json(res, 200, { scrollX: 12, scrollY: 34 });
          if (script.includes("window.scrollBy")) return json(res, 200, { scrollX: 0, scrollY: 600 });
          return json(res, 200, null);
        }
        if (req.method === "DELETE" && path === "/session/sess_scroll") return json(res, 200, null);
        return json(res, 404, { error: "unknown command", message: path });
      });
    });
    const port = await listen(server);
    const session = await connectRealSafari({ baseUrl: `http://127.0.0.1:${port}` });
    const elementScroll = await session.scroll({ selector: "#pane", dx: 12, dy: 34 });
    expect(elementScroll).toMatchObject({ deltaX: 12, deltaY: 34, scrollX: 12, scrollY: 34 });
    expect(scripts.some((script) => script.includes("el.scrollBy"))).toBe(true);
    expect(scripts.some((script) => script.includes("window.scrollBy"))).toBe(false);
    scripts.length = 0;
    const windowScroll = await session.scroll({ direction: "down", amount: 600 });
    expect(windowScroll).toMatchObject({ deltaY: 600, scrollY: 600 });
    expect(scripts.some((script) => script.includes("window.scrollBy"))).toBe(true);
    expect(scripts.some((script) => script.includes("el.scrollBy"))).toBe(false);
    await session.close();
  });
});
