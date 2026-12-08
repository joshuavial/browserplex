import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttp, type Server as HttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCommand } from "../cli/commands.js";
import { sessionCreate } from "../core/actions.js";
import { connectRemoteChrome, protectedRemoteEdgePids } from "../core/remote-chrome.js";
import { sessionManager } from "../core/sessions.js";
import type { RealChromeSession } from "../core/real-chrome.js";

const FAKE_SSH = `#!/usr/bin/env node
import { createServer as createHttp } from "node:http";
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
if (process.env.FAKE_SSH_ARGV_OUT) writeFileSync(process.env.FAKE_SSH_ARGV_OUT, JSON.stringify(argv));
if (process.env.FAKE_SSH_PID_OUT) writeFileSync(process.env.FAKE_SSH_PID_OUT, String(process.pid));
if (process.env.FAKE_SSH_MARKER_OUT) writeFileSync(process.env.FAKE_SSH_MARKER_OUT, process.env.BP_PARENT_SECRET_MARKER ?? "");
const mode = process.env.FAKE_SSH_MODE || "ready";
if (mode === "exit") process.exit(1);
const spec = argv[argv.indexOf("-L") + 1] || "";
const match = /^127\\.0\\.0\\.1:(\\d+):127\\.0\\.0\\.1:(\\d+)$/.exec(spec);
if (!match) process.exit(2);
const port = Number(match[1]);
if (mode === "redirect") {
  createHttp((req, res) => {
    res.writeHead(302, { Location: process.env.FAKE_SSH_REDIRECT_TO || "http://127.0.0.1/off" });
    res.end();
  }).listen(port, "127.0.0.1");
} else {
  createServer((socket) => socket.end()).listen(port, "127.0.0.1");
}
setInterval(() => {}, 1000);
`;

const temps: string[] = [];
const decoys: ChildProcess[] = [];
const servers: Array<Server | HttpServer> = [];

afterEach(async () => {
  await sessionManager.destroyAll();
  for (const child of decoys.splice(0)) child.kill("SIGKILL");
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function freePort(): Promise<number> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  servers.pop();
  if (!Number.isInteger(port) || port < 1) throw new Error("could not allocate a 127.0.0.1 port");
  return port;
}

function pidAlive(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function fixture(): Promise<{ dir: string; sshPath: string; argvOut: string; pidOut: string; markerOut: string }> {
  const dir = await mkdtemp(join(tmpdir(), "bp-remote-chrome-"));
  temps.push(dir);
  const sshPath = join(dir, "fake-ssh");
  await writeFile(sshPath, FAKE_SSH, { mode: 0o755 });
  return {
    dir,
    sshPath,
    argvOut: join(dir, "argv.json"),
    pidOut: join(dir, "pid"),
    markerOut: join(dir, "marker"),
  };
}

function versionBody(remotePort: number, browser = "Chrome/1.2.3"): { status: number; body: string } {
  return {
    status: 200,
    body: JSON.stringify({
      Browser: browser,
      webSocketDebuggerUrl: `ws://127.0.0.1:${remotePort}/devtools/browser/chrome-test`,
    }),
  };
}

function stubChrome(wsUrl: string, closed: { chrome: boolean; browser: boolean }): RealChromeSession {
  return {
    kind: "real-chrome",
    wsUrl,
    browser: { close: async () => { closed.browser = true; } } as RealChromeSession["browser"],
    context: {} as RealChromeSession["context"],
    currentPage: () => ({}) as ReturnType<RealChromeSession["currentPage"]>,
    currentUrl: () => "about:blank",
    ownedTargetIds: () => new Set<string>(),
    tabs: async () => ({ text: "Tabs (0):" }),
    close: async () => { closed.chrome = true; },
  };
}

describe("remote-chrome session", () => {
  it("parses an explicit remote-chrome command and no local Chrome flags", () => {
    const create = parseCommand([
      "session", "create", "chrome",
      "--browser", "remote-chrome",
      "--ssh-path", "/tmp/fake-ssh",
      "--transport-host", "chrome-host",
      "--remote-port", "9222",
      "--local-port", "9333",
    ]);
    expect(create.args).toMatchObject({
      name: "chrome",
      type: "remote-chrome",
      sshPath: "/tmp/fake-ssh",
      transportHost: "chrome-host",
      remotePort: 9222,
      localPort: 9333,
    });
  });

  it("rejects ssh flags on real-chrome before a forward can start", async () => {
    await expect(sessionCreate({
      name: "local-chrome",
      type: "real-chrome",
      sshPath: "/tmp/fake-ssh",
      transportHost: "chrome-host",
      remotePort: 9222,
      localPort: 9333,
    })).rejects.toThrow(/remote-chrome/);
    expect(sessionManager.get("local-chrome")).toBeUndefined();
  });

  it("requires the four transport flags and does not launch local Chrome", async () => {
    await expect(sessionCreate({ name: "missing", type: "remote-chrome" })).rejects.toThrow(/--ssh-path/);
    expect(sessionManager.get("missing")).toBeUndefined();
  });

  it("starts the fake forward, reports the CDP browser label, and closes only that forward", async () => {
    const localPort = await freePort();
    const remotePort = await freePort();
    const bin = await fixture();
    const seen: string[] = [];
    const closed = { chrome: false, browser: false };
    const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    decoys.push(decoy);
    const previous = process.env.BP_PARENT_SECRET_MARKER;
    process.env.BP_PARENT_SECRET_MARKER = "not-copied";
    try {
      const session = await connectRemoteChrome({
        sshPath: bin.sshPath,
        host: "chrome-host",
        remotePort,
        localPort,
        startupTimeoutMs: 2000,
        extraEnv: {
          FAKE_SSH_ARGV_OUT: bin.argvOut,
          FAKE_SSH_PID_OUT: bin.pidOut,
          FAKE_SSH_MARKER_OUT: bin.markerOut,
        },
        fetchJsonVersion: async (url) => {
          seen.push(url);
          return versionBody(remotePort);
        },
        connectChrome: async (wsUrl) => stubChrome(wsUrl, closed),
      });
      const argv = JSON.parse(await readFile(bin.argvOut, "utf8")) as string[];
      const ownedPid = Number(await readFile(bin.pidOut, "utf8"));
      expect(argv).toContain("-N");
      expect(argv).toContain(`127.0.0.1:${localPort}:127.0.0.1:${remotePort}`);
      expect(argv.at(-1)).toBe("chrome-host");
      expect(await readFile(bin.markerOut, "utf8")).toBe("");
      expect(seen).toEqual([`http://127.0.0.1:${localPort}/json/version`]);
      expect(session.kind).toBe("remote-chrome");
      expect(session.browserLabel).toBe("Chrome/1.2.3");
      expect(session.localWsUrl).toBe(`ws://127.0.0.1:${localPort}/devtools/browser/chrome-test`);
      expect(protectedRemoteEdgePids.has(ownedPid)).toBe(true);
      await session.close();
      expect(closed.chrome).toBe(true);
      expect(closed.browser).toBe(false);
      expect(protectedRemoteEdgePids.has(ownedPid)).toBe(false);
      expect(pidAlive(ownedPid)).toBe(false);
      expect(pidAlive(decoy.pid)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.BP_PARENT_SECRET_MARKER;
      else process.env.BP_PARENT_SECRET_MARKER = previous;
    }
  });

  it("ignores a browser label that can rewrite a terminal", async () => {
    for (const browser of ["Chrome\u2028second", "Chrome\u001b[2J"]) {
      const localPort = await freePort();
      const remotePort = await freePort();
      const bin = await fixture();
      const closed = { chrome: false, browser: false };
      const session = await connectRemoteChrome({
        sshPath: bin.sshPath,
        host: "chrome-host",
        remotePort,
        localPort,
        startupTimeoutMs: 2000,
        extraEnv: { FAKE_SSH_PID_OUT: bin.pidOut },
        fetchJsonVersion: async () => versionBody(remotePort, browser),
        connectChrome: async (wsUrl) => stubChrome(wsUrl, closed),
      });
      expect(session.browserLabel).toBeUndefined();
      expect(session.localWsUrl).toBe(`ws://127.0.0.1:${localPort}/devtools/browser/chrome-test`);
      await session.close();
      expect(closed.chrome).toBe(true);
      expect(closed.browser).toBe(false);
      const ownedPid = Number(await readFile(bin.pidOut, "utf8"));
      expect(protectedRemoteEdgePids.has(ownedPid)).toBe(false);
      expect(pidAlive(ownedPid)).toBe(false);
    }
  });

  it("drops the forward when the connector fails and does not keep a session", async () => {
    const localPort = await freePort();
    const remotePort = await freePort();
    const bin = await fixture();
    await expect(sessionManager.create("chrome-fail", "remote-chrome", false, {
      sshPath: bin.sshPath,
      host: "chrome-host",
      remotePort,
      localPort,
      startupTimeoutMs: 2000,
      extraEnv: { FAKE_SSH_PID_OUT: bin.pidOut },
      fetchJsonVersion: async () => versionBody(remotePort),
      connectChrome: async () => { throw new Error("connector refused"); },
    })).rejects.toThrow(/connector refused/);
    const ownedPid = Number(await readFile(bin.pidOut, "utf8"));
    expect(sessionManager.get("chrome-fail")).toBeUndefined();
    expect(protectedRemoteEdgePids.has(ownedPid)).toBe(false);
    expect(pidAlive(ownedPid)).toBe(false);
  });

  it("does not protect a pid when the forward exits during startup", async () => {
    const before = new Set(protectedRemoteEdgePids);
    const localPort = await freePort();
    const remotePort = await freePort();
    const bin = await fixture();
    await expect(sessionManager.create("chrome-start", "remote-chrome", false, {
      sshPath: bin.sshPath,
      host: "chrome-host",
      remotePort,
      localPort,
      startupTimeoutMs: 2000,
      extraEnv: { FAKE_SSH_MODE: "exit", FAKE_SSH_PID_OUT: bin.pidOut },
    })).rejects.toThrow(/exited/);
    expect(sessionManager.get("chrome-start")).toBeUndefined();
    expect(protectedRemoteEdgePids).toEqual(before);
  });

  it("still stops the forward when owned-target close fails", async () => {
    const localPort = await freePort();
    const remotePort = await freePort();
    const bin = await fixture();
    const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    decoys.push(decoy);
    const closed = { chrome: false, browser: false };
    const created = await sessionManager.create("chrome-destroy", "remote-chrome", false, {
      sshPath: bin.sshPath,
      host: "chrome-host",
      remotePort,
      localPort,
      startupTimeoutMs: 2000,
      extraEnv: { FAKE_SSH_PID_OUT: bin.pidOut },
      fetchJsonVersion: async () => versionBody(remotePort),
      connectChrome: async (wsUrl) => {
        const stub = stubChrome(wsUrl, closed);
        stub.close = async () => {
          closed.chrome = true;
          throw new Error("target close failed");
        };
        return stub;
      },
    });
    const ownedPid = Number(await readFile(bin.pidOut, "utf8"));
    expect(protectedRemoteEdgePids.has(ownedPid)).toBe(true);
    await sessionManager.destroy("chrome-destroy");
    expect(created.remoteChrome).toBeDefined();
    expect(closed.chrome).toBe(true);
    expect(closed.browser).toBe(false);
    expect(sessionManager.get("chrome-destroy")).toBeUndefined();
    expect(protectedRemoteEdgePids.has(ownedPid)).toBe(false);
    expect(pidAlive(ownedPid)).toBe(false);
    expect(pidAlive(decoy.pid)).toBe(true);
  });

  it("refuses a redirected json/version and does not connect", async () => {
    const localPort = await freePort();
    const remotePort = await freePort();
    const sinkPort = await freePort();
    const sink = createHttp((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(versionBody(remotePort).body);
    });
    servers.push(sink);
    await new Promise<void>((resolve, reject) => {
      sink.once("error", reject);
      sink.listen(sinkPort, "127.0.0.1", () => resolve());
    });
    const bin = await fixture();
    let connected = false;
    await expect(connectRemoteChrome({
      sshPath: bin.sshPath,
      host: "chrome-host",
      remotePort,
      localPort,
      startupTimeoutMs: 2000,
      extraEnv: {
        FAKE_SSH_MODE: "redirect",
        FAKE_SSH_PID_OUT: bin.pidOut,
        FAKE_SSH_REDIRECT_TO: `http://127.0.0.1:${sinkPort}/json/version`,
      },
      connectChrome: async () => { connected = true; throw new Error("must not connect"); },
    })).rejects.toThrow(/unexpected redirect/);
    const ownedPid = Number(await readFile(bin.pidOut, "utf8"));
    expect(connected).toBe(false);
    expect(protectedRemoteEdgePids.has(ownedPid)).toBe(false);
    expect(pidAlive(ownedPid)).toBe(false);
  });

  it("refuses user info on the advertised websocket before rewriting it", async () => {
    const localPort = await freePort();
    const remotePort = await freePort();
    const bin = await fixture();
    let connected = false;
    await expect(connectRemoteChrome({
      sshPath: bin.sshPath,
      host: "chrome-host",
      remotePort,
      localPort,
      startupTimeoutMs: 2000,
      extraEnv: { FAKE_SSH_PID_OUT: bin.pidOut },
      fetchJsonVersion: async () => ({
        status: 200,
        body: JSON.stringify({
          Browser: "Chrome/1.2.3",
          webSocketDebuggerUrl: `ws://user:secret@127.0.0.1:${remotePort}/devtools/browser/nope`,
        }),
      }),
      connectChrome: async () => { connected = true; throw new Error("must not connect"); },
    })).rejects.toThrow(/user info/);
    const ownedPid = Number(await readFile(bin.pidOut, "utf8"));
    expect(connected).toBe(false);
    expect(protectedRemoteEdgePids.has(ownedPid)).toBe(false);
    expect(pidAlive(ownedPid)).toBe(false);
  });
});
