import { spawn, type ChildProcess } from "node:child_process";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  startOwnedLoopbackForward,
  type OwnedLoopbackForward,
  type OwnedLoopbackForwardRequest,
} from "../core/remote-transport.js";

const FAKE_SSH = `#!/usr/bin/env node
import { createServer } from "node:net";
import { existsSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (process.env.FAKE_SSH_ARGV_OUT) writeFileSync(process.env.FAKE_SSH_ARGV_OUT, JSON.stringify(argv));
if (process.env.FAKE_SSH_PID_OUT) writeFileSync(process.env.FAKE_SSH_PID_OUT, String(process.pid));
if (process.env.FAKE_SSH_MARKER_OUT) {
  writeFileSync(process.env.FAKE_SSH_MARKER_OUT, process.env.BP_PARENT_SECRET_MARKER ?? "");
}
const mode = process.env.FAKE_SSH_MODE || "ready";
if (mode === "leak") {
  console.error("-----BEGIN OPENSSH PRIVATE KEY-----\\nsecret-key-material\\n-----END OPENSSH PRIVATE KEY-----");
  process.exit(1);
}
if (mode === "exit") process.exit(1);

function listenFromArgv() {
  const spec = argv[argv.indexOf("-L") + 1] || "";
  const match = /^127\\.0\\.0\\.1:(\\d+):127\\.0\\.0\\.1:(\\d+)$/.exec(spec);
  if (!match) process.exit(2);
  const server = createServer((socket) => socket.end());
  server.listen(Number(match[1]), "127.0.0.1");
}

if (mode === "timeout") {
  setInterval(() => {}, 1000);
} else {
  listenFromArgv();
  if (mode === "exit-on-file") {
    const stop = process.env.FAKE_SSH_STOP_FILE;
    setInterval(() => {
      if (stop && existsSync(stop)) process.exit(0);
    }, 20);
  }
}
`;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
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

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function connectLoopback(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const client = createConnection({ host: "127.0.0.1", port, family: 4 });
    client.once("connect", () => {
      client.end();
      resolve();
    });
    client.once("error", reject);
  });
}

describe("owned loopback forward", () => {
  const children: ChildProcess[] = [];
  const closers: Array<() => Promise<void>> = [];
  const dirs: string[] = [];
  const servers: Server[] = [];
  const pidFiles: string[] = [];

  afterEach(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
    for (const child of children.splice(0)) {
      if (pidAlive(child.pid)) child.kill("SIGKILL");
    }
    for (const file of pidFiles.splice(0)) {
      try {
        const pid = Number(await readFile(file, "utf8"));
        if (pid > 1 && pidAlive(pid)) process.kill(pid, "SIGKILL");
      } catch {
        /* fake never started */
      }
    }
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
    delete process.env.BP_PARENT_SECRET_MARKER;
  });

  async function fakeDir(): Promise<{ dir: string; sshPath: string; argvFile: string; pidFile: string }> {
    const dir = await mkdtemp(join(tmpdir(), "bp-forward-"));
    dirs.push(dir);
    const sshPath = join(dir, "fake-ssh");
    await writeFile(sshPath, FAKE_SSH, "utf8");
    await chmod(sshPath, 0o755);
    const pidFile = join(dir, "pid");
    pidFiles.push(pidFile);
    return { dir, sshPath, argvFile: join(dir, "argv.json"), pidFile };
  }

  function startDecoy(): ChildProcess {
    const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(decoy);
    return decoy;
  }

  function track(forward: OwnedLoopbackForward): OwnedLoopbackForward {
    closers.push(() => forward.close());
    return forward;
  }

  async function request(
    fake: { sshPath: string; argvFile: string; pidFile: string },
    overrides: Partial<OwnedLoopbackForwardRequest> = {},
  ): Promise<OwnedLoopbackForwardRequest> {
    return {
      sshPath: fake.sshPath,
      host: "forward-test-host",
      remotePort: 9333,
      localPort: await freePort(),
      startupTimeoutMs: 2000,
      extraEnv: {
        FAKE_SSH_ARGV_OUT: fake.argvFile,
        FAKE_SSH_PID_OUT: fake.pidFile,
        FAKE_SSH_MODE: "ready",
      },
      ...overrides,
    };
  }

  it("starts a mock ssh forward on 127.0.0.1 and close stops only that child", async () => {
    const fake = await fakeDir();
    const decoy = startDecoy();
    const spec = await request(fake);
    const forward = track(await startOwnedLoopbackForward(spec));

    expect(forward.connected()).toBe(true);
    expect(forward.localHost).toBe("127.0.0.1");
    expect(forward.localPort).toBe(spec.localPort);
    expect(forward.remoteHost).toBe("127.0.0.1");
    expect(forward.remotePort).toBe(9333);
    expect(JSON.parse(await readFile(fake.argvFile, "utf8"))).toEqual([
      "-N",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=2",
      "-L",
      `127.0.0.1:${spec.localPort}:127.0.0.1:9333`,
      "--",
      "forward-test-host",
    ]);
    await connectLoopback(spec.localPort);

    const ownedPid = forward.pid;
    await forward.close();
    await forward.close();
    expect(forward.connected()).toBe(false);
    expect(pidAlive(ownedPid)).toBe(false);
    expect(pidAlive(decoy.pid)).toBe(true);
  });

  it("does not copy the parent environment into the fake ssh process", async () => {
    const fake = await fakeDir();
    const markerFile = join(fake.dir, "marker");
    process.env.BP_PARENT_SECRET_MARKER = "not-copied";
    const spec = await request(fake);
    spec.extraEnv = { ...spec.extraEnv, FAKE_SSH_MARKER_OUT: markerFile };
    const forward = track(await startOwnedLoopbackForward(spec));
    expect(await readFile(markerFile, "utf8")).toBe("");
    await forward.close();
  });

  it("accepts one user@host token and still forwards only 127.0.0.1", async () => {
    const fake = await fakeDir();
    const spec = await request(fake, { host: "tester@forward-test-host" });
    const forward = track(await startOwnedLoopbackForward(spec));
    const argv = JSON.parse(await readFile(fake.argvFile, "utf8")) as string[];
    expect(argv.at(-1)).toBe("tester@forward-test-host");
    expect(argv).toContain(`127.0.0.1:${spec.localPort}:127.0.0.1:9333`);
    expect(forward.connected()).toBe(true);
  });

  it("refuses a local port that is already accepting and does not spawn", async () => {
    const fake = await fakeDir();
    const localPort = await freePort();
    const server = createServer((socket) => socket.end());
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(localPort, "127.0.0.1", () => resolve());
    });
    const spec = await request(fake, { localPort });
    await expect(startOwnedLoopbackForward(spec)).rejects.toThrow(/already accepting/);
    expect(await fileExists(fake.argvFile)).toBe(false);
    expect(await fileExists(fake.pidFile)).toBe(false);
    await connectLoopback(localPort);
  });

  it("rejects when the mock ssh exits before the local port accepts", async () => {
    const fake = await fakeDir();
    const decoy = startDecoy();
    const spec = await request(fake);
    spec.extraEnv = { ...spec.extraEnv, FAKE_SSH_MODE: "exit" };
    await expect(startOwnedLoopbackForward(spec)).rejects.toThrow(/exited/);
    const pid = Number(await readFile(fake.pidFile, "utf8"));
    expect(pidAlive(pid)).toBe(false);
    expect(pidAlive(decoy.pid)).toBe(true);
  });

  it("stops only the owned child when startup times out", async () => {
    const fake = await fakeDir();
    const decoy = startDecoy();
    const spec = await request(fake, { startupTimeoutMs: 1000 });
    spec.extraEnv = { ...spec.extraEnv, FAKE_SSH_MODE: "timeout" };
    await expect(startOwnedLoopbackForward(spec)).rejects.toThrow(/timed out/);
    const argv = JSON.parse(await readFile(fake.argvFile, "utf8")) as string[];
    expect(argv).toContain("ConnectTimeout=1");
    const pid = Number(await readFile(fake.pidFile, "utf8"));
    expect(pidAlive(pid)).toBe(false);
    expect(pidAlive(decoy.pid)).toBe(true);
  });

  it("rejects a readiness probe that completes after the startup deadline", async () => {
    const fake = await fakeDir();
    const decoy = startDecoy();
    const spec = await request(fake, { startupTimeoutMs: 1000 });
    spec.extraEnv = { ...spec.extraEnv, FAKE_SSH_MODE: "timeout" };
    spec.probe = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      return true;
    };
    await expect(startOwnedLoopbackForward(spec)).rejects.toThrow(/timed out/);
    const pid = Number(await readFile(fake.pidFile, "utf8"));
    expect(pidAlive(pid)).toBe(false);
    expect(pidAlive(decoy.pid)).toBe(true);
  });

  it("cancels startup and stops only the owned child", async () => {
    const fake = await fakeDir();
    const decoy = startDecoy();
    const spec = await request(fake, { startupTimeoutMs: 5000 });
    spec.extraEnv = { ...spec.extraEnv, FAKE_SSH_MODE: "timeout" };
    const controller = new AbortController();
    const pending = startOwnedLoopbackForward({ ...spec, signal: controller.signal });
    const deadline = Date.now() + 2000;
    while (!(await fileExists(fake.pidFile)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    const pid = Number(await readFile(fake.pidFile, "utf8"));
    expect(pidAlive(pid)).toBe(false);
    expect(pidAlive(decoy.pid)).toBe(true);
  });

  it("reports the forward disconnected after the owned child exits", async () => {
    const fake = await fakeDir();
    const decoy = startDecoy();
    const stopFile = join(fake.dir, "stop");
    const spec = await request(fake);
    spec.extraEnv = { ...spec.extraEnv, FAKE_SSH_MODE: "exit-on-file", FAKE_SSH_STOP_FILE: stopFile };
    const forward = track(await startOwnedLoopbackForward(spec));
    expect(forward.connected()).toBe(true);
    await writeFile(stopFile, "stop", "utf8");
    const deadline = Date.now() + 1000;
    while (forward.connected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(forward.connected()).toBe(false);
    expect(pidAlive(forward.pid)).toBe(false);
    expect(pidAlive(decoy.pid)).toBe(true);
  });

  it("omits private-key stderr from the startup error", async () => {
    const fake = await fakeDir();
    const spec = await request(fake);
    spec.extraEnv = { ...spec.extraEnv, FAKE_SSH_MODE: "leak" };
    const error = await startOwnedLoopbackForward(spec).then(
      () => {
        throw new Error("expected the leaking child to fail startup");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).toMatch(/exited/);
    expect(message).not.toContain("secret-key-material");
    expect(message).not.toContain("PRIVATE KEY");
  });

  it.each([
    [{ host: "-oProxyCommand=evil" }, /destination token/],
    [{ host: "user:pass@forward-test-host" }, /destination token/],
    [{ host: "bad host" }, /destination token/],
    [{ host: "" }, /destination token/],
    [{ host: "forward-test-host;id" }, /destination token/],
    [{ remotePort: 0 }, /remotePort/],
    [{ localPort: 65536 }, /localPort/],
    [{ localPort: 1.5 }, /localPort/],
    [{ sshPath: "fake-ssh" }, /absolute/],
    [{ startupTimeoutMs: 0 }, /startupTimeoutMs/],
  ] as const)("rejects %j before spawn", async (overrides, pattern) => {
    const fake = await fakeDir();
    const spec = await request(fake, overrides);
    await expect(startOwnedLoopbackForward(spec)).rejects.toThrow(pattern);
    expect(await fileExists(fake.pidFile)).toBe(false);
  });
});
