import { execFile, spawn } from "node:child_process";
import { appendFileSync, promises as fs } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCommand } from "../cli/commands.js";
import { browserFileUpload, sessionCreate, sessionDestroy } from "../core/actions.js";
import { connectAttachedFirefox, connectRealFirefox, protectedRealFirefoxPids, type RealFirefoxSession } from "../core/real-firefox.js";
import { protectedRemoteEdgePids } from "../core/remote-edge.js";
import { connectRemoteFirefox, type RemoteFirefoxSession } from "../core/remote-firefox.js";
import { sessionManager } from "../core/sessions.js";
import type { BrowserType } from "../core/types.js";

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
    execFile: vi.fn(() => { throw new Error("forbidden local process probe"); }),
  };
});

type Command = { id: number; method: string; params: Record<string, unknown> };
class SyntheticSocket extends EventTarget {
  static OPEN = 1;
  static failOpen = false;
  static holdOpen = false;
  static holdClose = false;
  static closeStarted: (() => void) | undefined;
  static sessionResult: unknown;
  static hook: ((cmd: Command, socket: SyntheticSocket) => boolean) | undefined;
  static latest: SyntheticSocket;
  static logPath: string | undefined;
  static endpoints: string[] = [];
  readyState = 1;
  commands: Command[] = [];
  seq = 0;
  constructor(readonly url: string) {
    super();
    SyntheticSocket.latest = this;
    SyntheticSocket.endpoints.push(url);
    queueMicrotask(() => {
      if (!SyntheticSocket.holdOpen) this.dispatchEvent(new Event(SyntheticSocket.failOpen ? "error" : "open"));
    });
  }
  record(event: string) { if (SyntheticSocket.logPath) appendFileSync(SyntheticSocket.logPath, `${event}\n`); }
  reply(cmd: Command, result: unknown = {}) {
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type: "success", id: cmd.id, result }),
    })));
  }
  fail(cmd: Command, message: string) {
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type: "error", id: cmd.id, error: "unsupported operation", message }),
    })));
  }
  send(text: string) {
    const cmd = JSON.parse(text) as Command;
    this.commands.push(cmd);
    this.record(`${cmd.method}${cmd.params.context ? `:${cmd.params.context}` : ""}`);
    if (SyntheticSocket.hook?.(cmd, this)) return;
    const result = cmd.method === "session.new" ? SyntheticSocket.sessionResult
      : cmd.method === "browsingContext.create" ? { context: `owned-${++this.seq}` }
      : cmd.method === "browsingContext.getTree" ? {
        contexts: [{ context: "user-tab", url: "https://example.com/" }, ...Array.from({ length: this.seq }, (_, i) => ({ context: `owned-${i + 1}` }))],
      } : {};
    this.reply(cmd, result);
  }
  close() {
    if (this.readyState === 3) return;
    this.record("socket.close");
    this.readyState = 2;
    SyntheticSocket.closeStarted?.();
    if (!SyntheticSocket.holdClose) this.finishClose();
  }
  finishClose() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

const sessions: Array<RealFirefoxSession | RemoteFirefoxSession> = [];
const dirs: string[] = [];
beforeEach(() => {
  SyntheticSocket.failOpen = false;
  SyntheticSocket.holdOpen = false;
  SyntheticSocket.holdClose = false;
  SyntheticSocket.closeStarted = undefined;
  SyntheticSocket.sessionResult = { sessionId: "remote-session", capabilities: { "moz:processID": 987654 } };
  SyntheticSocket.hook = undefined;
  SyntheticSocket.logPath = undefined;
  SyntheticSocket.endpoints = [];
  vi.stubGlobal("WebSocket", SyntheticSocket);
});
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close().catch(() => {});
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  protectedRealFirefoxPids.delete(987654);
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const endpoint = "ws://127.0.0.1:9333/session";
async function attach(signal?: AbortSignal, startupTimeoutMs = 500) {
  const session = await connectAttachedFirefox({ wsUrl: endpoint, startupTimeoutMs, signal });
  sessions.push(session);
  return session;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

// FIRST regression ran against connectRealFirefox before the attach-only seam existed: both assertions failed.
describe("remote lifecycle isolation regression", () => {
  it("does not register a remote moz:processID as a protected local PID", async () => {
    await attach();
    expect(protectedRealFirefoxPids.has(987654)).toBe(false);
  });
  it("never discovers local processes or reads profiles after a remote socket failure", async () => {
    SyntheticSocket.failOpen = true;
    const readFile = vi.spyOn(fs, "readFile");
    await expect(attach()).rejects.toThrow(/Could not connect/);
    expect(execFile).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(SyntheticSocket.endpoints).toEqual([endpoint]);
  });
  it("retains local process discovery on the existing local API's failure path", async () => {
    SyntheticSocket.failOpen = true;
    const findRunningFirefoxPids = vi.fn(async () => []);
    await expect(connectRealFirefox({ wsUrl: endpoint }, undefined, { findRunningFirefoxPids })).rejects.toThrow(/not running/);
    expect(findRunningFirefoxPids).toHaveBeenCalledTimes(1);
  });
  it("retains local PID protection and permissive local subscriptions", async () => {
    SyntheticSocket.hook = (cmd, socket) => {
      if (cmd.method !== "session.subscribe") return false;
      socket.fail(cmd, "local compatibility"); return true;
    };
    const local = await connectRealFirefox({ wsUrl: endpoint });
    sessions.push(local);
    expect(protectedRealFirefoxPids.has(987654)).toBe(true);
    await local.close();
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe("strict attach-only BiDi lifecycle", () => {
  it("uses the exact handshake, background context and context-scoped subscriptions", async () => {
    const session = await attach();
    expect(session.sessionId).toBe("remote-session");
    expect(SyntheticSocket.endpoints).toEqual([endpoint]);
    const commands = SyntheticSocket.latest.commands;
    expect(commands[0]).toMatchObject({ method: "session.new", params: { capabilities: {} } });
    expect(commands[1]).toMatchObject({ method: "browsingContext.create", params: { type: "tab", background: true } });
    expect(commands[2]).toMatchObject({ method: "session.subscribe", params: { contexts: ["owned-1"], events: expect.arrayContaining(["log.entryAdded", "browsingContext.contextDestroyed"]) } });
    await expect(session.tabs({ action: "close", index: 0 })).rejects.toThrow(/not opened/);
    await Promise.all([session.close(), session.close()]);
    expect(commands.filter((c) => c.method === "browsingContext.close").map((c) => c.params.context)).toEqual(["owned-1"]);
    expect(commands.filter((c) => c.method === "session.end")).toHaveLength(1);
    expect(commands.some((c) => c.method === "browser.close")).toBe(false);
  });
  it("keeps explicit port 80 valid despite WHATWG default-port normalization", async () => {
    const wsUrl = "ws://127.0.0.1:80/session";
    const session = await connectAttachedFirefox({ wsUrl, startupTimeoutMs: 500 });
    sessions.push(session);
    expect(session.wsUrl).toBe(wsUrl);
    expect(SyntheticSocket.endpoints).toEqual([wsUrl]);
  });
  it.each([
    "ws://user@127.0.0.1:9333/session", "ws://localhost:9333/session", "ws://127.0.0.1:9333/other",
    "ws://127.0.0.1:9333/session?x=1", "http://127.0.0.1:9333/session", "ws://127.0.0.1:0/session",
  ])("refuses alternate endpoint %s before opening a socket", async (wsUrl) => {
    await expect(connectAttachedFirefox({ wsUrl })).rejects.toThrow(/requires/);
    expect(SyntheticSocket.endpoints).toEqual([]);
  });
  it.each([{}, { sessionId: 3 }, { sessionId: " " }])("rejects malformed session.new %j and ends only its new session", async (result) => {
    SyntheticSocket.sessionResult = result;
    await expect(attach()).rejects.toThrow(/valid session id/);
    expect(SyntheticSocket.latest.commands.map((c) => c.method)).toEqual(["session.new", "session.end"]);
    expect(SyntheticSocket.latest.readyState).toBe(3);
  });
  it("cleans startup subscription failure and retains the primary error when cleanup fails", async () => {
    SyntheticSocket.hook = (cmd, socket) => {
      if (!["session.subscribe", "browsingContext.close"].includes(cmd.method)) return false;
      socket.fail(cmd, cmd.method === "session.subscribe" ? "primary subscription failure" : "secondary cleanup failure");
      return true;
    };
    const error = await attach().catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/primary subscription failure.*cleanup could not be confirmed/);
    expect(((error as Error).cause as Error).message).toContain("primary subscription failure");
    expect(SyntheticSocket.latest.commands.slice(-2).map((c) => c.method)).toEqual(["browsingContext.close", "session.end"]);
    expect(SyntheticSocket.latest.readyState).toBe(3);
  });
  it("rejects a malformed context id and reports ownership uncertainty", async () => {
    SyntheticSocket.hook = (cmd, socket) => {
      if (cmd.method !== "browsingContext.create") return false;
      socket.reply(cmd, { context: " " }); return true;
    };
    await expect(attach()).rejects.toThrow(/valid context id.*cleanup could not be confirmed/);
    expect(SyntheticSocket.latest.commands.at(-1)?.method).toBe("session.end");
  });
  it("waits for socket closure on failed startup before rejecting", async () => {
    SyntheticSocket.failOpen = true;
    SyntheticSocket.holdClose = true;
    const closing = deferred<void>();
    SyntheticSocket.closeStarted = () => closing.resolve();
    let finished = false;
    const pending = attach().finally(() => { finished = true; });
    const outcome = expect(pending).rejects.toThrow(/Could not connect/);
    await closing.promise;
    expect(finished).toBe(false);
    SyntheticSocket.latest.finishClose();
    await outcome;
  });
  it("rejects an already aborted startup without constructing a socket", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(attach(controller.signal)).rejects.toThrow(/cancelled/);
    expect(SyntheticSocket.endpoints).toEqual([]);
  });
  it("cancels a socket still opening", async () => {
    SyntheticSocket.holdOpen = true;
    const controller = new AbortController();
    const pending = attach(controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(SyntheticSocket.latest.readyState).toBe(3);
  });
  it("drains an already dispatched startup create on cancellation before teardown", async () => {
    const arrived = deferred<Command>();
    SyntheticSocket.hook = (cmd) => {
      if (cmd.method !== "browsingContext.create") return false;
      arrived.resolve(cmd); return true;
    };
    const controller = new AbortController();
    const pending = attach(controller.signal);
    const outcome = expect(pending).rejects.toThrow(/cancelled/);
    const cmd = await arrived.promise;
    controller.abort();
    SyntheticSocket.latest.reply(cmd, { context: "late-owned" });
    await outcome;
    expect(SyntheticSocket.latest.commands.slice(-2).map((c) => [c.method, c.params.context])).toEqual([
      ["browsingContext.close", "late-owned"], ["session.end", undefined],
    ]);
  });
  it("bounds the whole handshake and reports an unacknowledged create honestly", async () => {
    SyntheticSocket.hook = (cmd) => cmd.method === "browsingContext.create";
    await expect(attach(undefined, 30)).rejects.toThrow(/Timed out.*browsingContext.create.*cleanup could not be confirmed/);
    expect(SyntheticSocket.latest.readyState).toBe(3);
  });
  it("drains overlapping create and repeated close before session.end", async () => {
    const session = await attach();
    const arrived = deferred<Command>();
    SyntheticSocket.hook = (cmd) => {
      if (cmd.method !== "browsingContext.create") return false;
      arrived.resolve(cmd); return true;
    };
    const creating = session.tabs({ action: "new" });
    const rejected = expect(creating).rejects.toThrow(/closed while creating/);
    const cmd = await arrived.promise;
    const closing = session.close();
    const again = session.close();
    expect(SyntheticSocket.latest.commands.some((c) => c.method === "session.end")).toBe(false);
    SyntheticSocket.latest.reply(cmd, { context: "late-owned" });
    await Promise.all([rejected, closing, again]);
    expect(SyntheticSocket.latest.commands.slice(-3).map((c) => [c.method, c.params.context])).toEqual([
      ["browsingContext.close", "owned-1"], ["browsingContext.close", "late-owned"], ["session.end", undefined],
    ]);
  });
  it("drains an in-flight context destroy without duplicating it", async () => {
    const session = await attach();
    await session.tabs({ action: "new" });
    const arrived = deferred<Command>();
    SyntheticSocket.hook = (cmd) => {
      if (cmd.method !== "browsingContext.close" || cmd.params.context !== "owned-1") return false;
      arrived.resolve(cmd); return true;
    };
    const destroying = session.tabs({ action: "close", index: 1 });
    const cmd = await arrived.promise;
    const closing = session.close();
    expect(SyntheticSocket.latest.commands.some((c) => c.method === "session.end")).toBe(false);
    SyntheticSocket.latest.reply(cmd);
    await Promise.all([destroying, closing]);
    expect(SyntheticSocket.latest.commands.filter((c) => c.method === "browsingContext.close").map((c) => c.params.context)).toEqual(["owned-1", "owned-2"]);
  });
  it("settles a pending create after transport loss and retains cleanup uncertainty", async () => {
    const session = await attach();
    const arrived = deferred<void>();
    SyntheticSocket.hook = (cmd) => {
      if (cmd.method !== "browsingContext.create") return false;
      arrived.resolve(); return true;
    };
    const creating = session.tabs({ action: "new" });
    const outcome = expect(creating).rejects.toThrow(/connection closed/);
    await arrived.promise;
    SyntheticSocket.latest.close();
    await outcome;
    await expect(session.close()).rejects.toThrow(/could not be confirmed/);
  });
  it("reports transport loss rather than claiming remote cleanup", async () => {
    const session = await attach();
    SyntheticSocket.latest.close();
    await expect(session.close()).rejects.toThrow(/transport lost.*could not be confirmed/);
    await expect(session.close()).rejects.toThrow(/could not be confirmed/);
    expect(execFile).not.toHaveBeenCalled();
  });
});

// This executable is a synthetic loopback readiness listener, never SSH or a remote process.
const FAKE_FORWARD = `#!${process.execPath}
import { createServer } from 'node:net';
import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(process.env.ARGV_OUT, JSON.stringify(args));
if (process.env.MODE === 'exit') process.exit(7);
const spec = args[args.indexOf('-L') + 1];
const port = Number(spec.split(':')[1]);
process.on('SIGTERM', () => { appendFileSync(process.env.LOG_OUT, 'forward.close\\n'); process.exit(0); });
if (process.env.MODE !== 'no-listen') createServer(s => s.end()).listen(port, '127.0.0.1');
else setInterval(() => {}, 1000);
`;
async function fixture(mode = "ready") {
  const dir = await fs.mkdtemp(join(tmpdir(), "bp-remote-firefox-"));
  dirs.push(dir);
  const sshPath = join(dir, "fake-forward.mjs");
  const log = join(dir, "order.log");
  const argv = join(dir, "argv.json");
  await fs.writeFile(sshPath, FAKE_FORWARD, { mode: 0o700 });
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  const localPort = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  SyntheticSocket.logPath = log;
  const options = { sshPath, host: "synthetic-host", localPort, remotePort: 9222, startupTimeoutMs: 2000,
    extraEnv: { HOME: dir, TMPDIR: dir, BROWSERPLEX_DIR: dir, ARGV_OUT: argv, LOG_OUT: log, MODE: mode } };
  return { options, log, argv };
}

describe("owned fake forward + injected BiDi wrapper", () => {
  it("constructs only the forwarded /session endpoint and tears down socket before forward", async () => {
    const f = await fixture();
    const session = await connectRemoteFirefox(f.options);
    sessions.push(session);
    expect(session.localWsUrl).toBe(`ws://127.0.0.1:${f.options.localPort}/session`);
    expect(SyntheticSocket.endpoints).toEqual([session.localWsUrl]);
    expect(JSON.parse(await fs.readFile(f.argv, "utf8"))).toEqual([
      "-N", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=2",
      "-L", `127.0.0.1:${f.options.localPort}:127.0.0.1:9222`, "--", "synthetic-host",
    ]);
    await Promise.all([session.close(), session.close()]);
    expect((await fs.readFile(f.log, "utf8")).trim().split("\n").slice(-4)).toEqual([
      "browsingContext.close:owned-1", "session.end", "socket.close", "forward.close",
    ]);
    expect(protectedRealFirefoxPids.has(987654)).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
  });
  it("releases the forward on handshake failure without replacing the primary error", async () => {
    const f = await fixture();
    SyntheticSocket.sessionResult = {};
    await expect(connectRemoteFirefox(f.options)).rejects.toThrow(/valid session id/);
    expect((await fs.readFile(f.log, "utf8")).trim().split("\n").slice(-3)).toEqual(["session.end", "socket.close", "forward.close"]);
  });
  it("closes the owned forward after BiDi loss and reports remote cleanup uncertainty", async () => {
    const f = await fixture();
    const session = await connectRemoteFirefox(f.options);
    sessions.push(session);
    SyntheticSocket.latest.close();
    await expect(session.close()).rejects.toThrow(/could not be confirmed/);
    expect((await fs.readFile(f.log, "utf8")).trim().split("\n").at(-1)).toBe("forward.close");
  });
  it("reports actual fake-child tunnel loss without attempting any Firefox process action", async () => {
    const f = await fixture();
    const session = await connectRemoteFirefox(f.options);
    sessions.push(session);
    const child = vi.mocked(spawn).mock.results.at(-1)?.value;
    expect(child?.pid).toBeGreaterThan(1);
    const exited = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    child!.kill("SIGTERM");
    await exited;
    await expect(session.close()).rejects.toThrow(/forward lost.*cleanup could not be confirmed/);
    expect(execFile).not.toHaveBeenCalled();
    expect(protectedRealFirefoxPids.has(987654)).toBe(false);
  });
  it("rejects fake forward startup failure before opening BiDi", async () => {
    const f = await fixture("exit");
    await expect(connectRemoteFirefox(f.options)).rejects.toThrow(/exited/);
    expect(SyntheticSocket.endpoints).toEqual([]);
  });
  it("rejects ssh flags on real-firefox before local discovery", async () => {
    await expect(sessionCreate({
      name: "local-ff",
      type: "real-firefox",
      sshPath: "/tmp/fake-ssh",
      transportHost: "ff-host",
      remotePort: 9222,
      localPort: 9333,
    })).rejects.toThrow(/remote-firefox/);
    expect(sessionManager.get("local-ff")).toBeUndefined();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("requires the four transport flags and refuses a local Firefox profile", async () => {
    await expect(sessionCreate({ name: "missing-ff", type: "remote-firefox" })).rejects.toThrow(/--ssh-path/);
    expect(sessionManager.get("missing-ff")).toBeUndefined();
    await expect(sessionCreate({
      name: "profile-ff",
      type: "remote-firefox",
      sshPath: "/tmp/fake-ssh",
      transportHost: "ff-host",
      remotePort: 9222,
      localPort: 9333,
      firefoxProfile: "/tmp/not-a-profile",
    })).rejects.toThrow(/does not read a local profile/);
    expect(sessionManager.get("profile-ff")).toBeUndefined();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("selects an explicit remote-firefox session without local discovery or a protected remote pid", async () => {
    const parsed = parseCommand([
      "session", "create", "ff",
      "--browser", "remote-firefox",
      "--ssh-path", "/tmp/fake-ssh",
      "--transport-host", "ff-host",
      "--remote-port", "9222",
      "--local-port", "9333",
    ]);
    expect(parsed.args).toMatchObject({
      name: "ff",
      type: "remote-firefox",
      sshPath: "/tmp/fake-ssh",
      transportHost: "ff-host",
      remotePort: 9222,
      localPort: 9333,
    });
    const dir = await fs.mkdtemp(join(tmpdir(), "bp-remote-firefox-session-"));
    dirs.push(dir);
    const sshPath = join(dir, "fake-forward.mjs");
    await fs.writeFile(sshPath, `#!${process.execPath}
import { createServer } from "node:net";
const args = process.argv.slice(2);
const spec = args[args.indexOf("-L") + 1] || "";
const port = Number(spec.split(":")[1]);
createServer((socket) => socket.end()).listen(port, "127.0.0.1");
`, { mode: 0o700 });
    const probe = createServer();
    await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
    const address = probe.address();
    const localPort = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const before = new Set(protectedRealFirefoxPids);
    const created = await sessionCreate({
      name: "ff-session",
      type: "remote-firefox" as BrowserType,
      sshPath,
      transportHost: "ff-host",
      remotePort: 9222,
      localPort,
      startupTimeoutMs: 2000,
    });
    try {
      expect(created.data).toMatchObject({ name: "ff-session", type: "remote-firefox" });
      expect(created.text).toMatch(/not Windows acceptance/);
      const child = vi.mocked(spawn).mock.results.at(-1)?.value;
      expect(child?.pid).toBeGreaterThan(1);
      expect(protectedRemoteEdgePids.has(child!.pid!)).toBe(true);
      expect(protectedRealFirefoxPids.has(987654)).toBe(false);
      expect(protectedRealFirefoxPids).toEqual(before);
      expect(execFile).not.toHaveBeenCalled();
      expect(sessionManager.get("ff-session")?.type).toBe("remote-firefox");
      await expect(browserFileUpload({
        session: "ff-session",
        selector: "#file",
        files: ["/tmp/not-a-remote-file.txt"],
      })).rejects.toThrow(/no remote file transport/);
      expect(execFile).not.toHaveBeenCalled();
      await sessionManager.destroy("ff-session");
      expect(protectedRemoteEdgePids.has(child!.pid!)).toBe(false);
      expect(pidAlive(child!.pid!)).toBe(false);
    } finally {
      await sessionManager.destroy("ff-session").catch(() => {});
    }
  });

  it("session destroy reports a lost forward instead of success", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "bp-remote-firefox-lost-"));
    dirs.push(dir);
    const sshPath = join(dir, "fake-forward.mjs");
    await fs.writeFile(sshPath, `#!${process.execPath}
import { createServer } from "node:net";
const args = process.argv.slice(2);
const spec = args[args.indexOf("-L") + 1] || "";
const port = Number(spec.split(":")[1]);
createServer((socket) => socket.end()).listen(port, "127.0.0.1");
`, { mode: 0o700 });
    const probe = createServer();
    await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
    const address = probe.address();
    const localPort = typeof address === "object" && address ? address.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await sessionCreate({
      name: "ff-lost",
      type: "remote-firefox" as BrowserType,
      sshPath,
      transportHost: "ff-host",
      remotePort: 9222,
      localPort,
      startupTimeoutMs: 2000,
    });
    const child = vi.mocked(spawn).mock.results.at(-1)?.value;
    expect(child?.pid).toBeGreaterThan(1);
    const exited = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    child!.kill("SIGTERM");
    await exited;
    await expect(sessionDestroy({ name: "ff-lost" })).rejects.toThrow(/cleanup could not be confirmed/);
    expect(sessionManager.get("ff-lost")).toBeUndefined();
    expect(protectedRemoteEdgePids.has(child!.pid!)).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("cancels forward readiness and stops only the fake child", async () => {
    const f = await fixture("no-listen");
    const controller = new AbortController();
    // Probe cancellation is bounded even if it happens before the child installs its handler.
    const pending = connectRemoteFirefox({ ...f.options, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(SyntheticSocket.endpoints).toEqual([]);
  });
});
