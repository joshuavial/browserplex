import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";

export interface OwnedLoopbackForwardRequest {
  /** Absolute path to the SSH executable. Callers inject it. There is no default. */
  sshPath: string;
  /** SSH destination token, such as `nuc` or `user@nuc`. Not a shell command. */
  host: string;
  /** TCP port on the remote machine's 127.0.0.1. */
  remotePort: number;
  /** TCP port bound on this machine's 127.0.0.1. */
  localPort: number;
  /** How long to wait for the local port before the owned child is stopped. */
  startupTimeoutMs: number;
  signal?: AbortSignal;
  /**
   * Names copied onto a child environment that otherwise contains only PATH.
   * The parent environment is not inherited.
   */
  extraEnv?: Record<string, string>;
  /**
   * Readiness probe for 127.0.0.1:localPort. Tests may replace it.
   * The default connects to that literal address. A result that arrives at or
   * after startupTimeoutMs is a timeout, not readiness.
   */
  probe?: (port: number) => Promise<boolean>;
}

export interface OwnedLoopbackForward {
  pid: number;
  localHost: "127.0.0.1";
  localPort: number;
  remoteHost: "127.0.0.1";
  remotePort: number;
  /** False once the owned child has exited or close has started. */
  connected(): boolean;
  /** Signal only the owned child. Safe to call more than once. */
  close(): Promise<void>;
}

interface TrackedChild {
  readonly pid: number | undefined;
  readonly exited: boolean;
  readonly stopping: boolean;
  detail(): string;
  stop(): Promise<void>;
}

const CANCELLED = "owned ssh forward cancelled";

function requireSshPath(sshPath: unknown): string {
  if (typeof sshPath !== "string" || !path.isAbsolute(sshPath) || sshPath.includes("\0") || /[\r\n]/.test(sshPath)) {
    throw new Error("sshPath must be an absolute path to an executable");
  }
  return sshPath;
}

function requireHost(host: unknown): string {
  if (
    typeof host !== "string" ||
    host.length < 1 ||
    host.length > 253 ||
    host.startsWith("-") ||
    !/^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/.test(host)
  ) {
    throw new Error("ssh host must be one destination token without a password or shell characters");
  }
  return host;
}

function requirePort(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${label} must be an integer from 1 to 65535`);
  }
  return value;
}

function requireTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 120_000) {
    throw new Error("startupTimeoutMs must be an integer from 1 to 120000");
  }
  return value;
}

function childEnvironment(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: typeof process.env.PATH === "string" && process.env.PATH.length > 0 ? process.env.PATH : "/usr/bin:/bin",
  };
  if (extra === undefined) return env;
  for (const [key, value] of Object.entries(extra)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key === "PATH") {
      throw new Error(`extraEnv ${key} is not a usable environment name`);
    }
    if (typeof value !== "string" || value.includes("\0") || /[\r\n]/.test(value)) {
      throw new Error(`extraEnv ${key} must be a single-line string`);
    }
    env[key] = value;
  }
  return env;
}

function publicStderr(text: string): string {
  if (/PRIVATE KEY|BEGIN [A-Z0-9 ]*KEY/.test(text)) return "";
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error(CANCELLED));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(CANCELLED));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port, family: 4 });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(100, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function trackChild(child: ChildProcess): TrackedChild {
  let exited = false;
  let stopping: Promise<void> | undefined;
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | undefined;
  let stderr = "";
  let resolveExit: () => void = () => {};
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  child.stdout?.resume();
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length >= 4096) return;
    stderr += chunk.slice(0, 4096 - stderr.length);
  });
  child.once("error", (error: Error) => {
    spawnError = error;
  });
  child.once("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
    resolveExit();
  });

  async function stopOnce(): Promise<void> {
    if (!exited && child.pid !== undefined && child.pid > 1) {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      const stopped = await Promise.race([exitPromise.then(() => true), sleep(500).then(() => false)]);
      if (!stopped && !exited && child.pid > 1) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        await Promise.race([exitPromise, sleep(500)]);
      }
    }
  }

  return {
    get pid() {
      return child.pid;
    },
    get exited() {
      return exited;
    },
    get stopping() {
      return stopping !== undefined;
    },
    detail() {
      const parts: string[] = [];
      if (spawnError) parts.push(spawnError.message);
      if (exitSignal) parts.push(`signal ${exitSignal}`);
      else if (exitCode !== null) parts.push(`code ${exitCode}`);
      const text = publicStderr(stderr);
      if (text) parts.push(text);
      return parts.join("; ");
    },
    stop() {
      if (!stopping) stopping = stopOnce();
      return stopping;
    },
  };
}

function forwardArgs(localPort: number, remotePort: number, startupTimeoutMs: number, host: string): string[] {
  const connectTimeout = String(Math.max(1, Math.ceil(startupTimeoutMs / 1000)));
  return [
    "-N",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    `ConnectTimeout=${connectTimeout}`,
    "-L",
    `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    "--",
    host,
  ];
}

/**
 * Start an owned `ssh -N` local forward. Both forward ends are 127.0.0.1.
 * BatchMode only refuses prompts; it is not a privacy boundary.
 * This function does not choose an SSH binary.
 */
export async function startOwnedLoopbackForward(
  request: OwnedLoopbackForwardRequest,
): Promise<OwnedLoopbackForward> {
  const sshPath = requireSshPath(request.sshPath);
  const host = requireHost(request.host);
  const remotePort = requirePort(request.remotePort, "remotePort");
  const localPort = requirePort(request.localPort, "localPort");
  const startupTimeoutMs = requireTimeout(request.startupTimeoutMs);
  if (request.signal !== undefined && typeof request.signal.aborted !== "boolean") {
    throw new Error("signal must be an AbortSignal");
  }
  if (request.probe !== undefined && typeof request.probe !== "function") {
    throw new Error("probe must be a function");
  }
  const env = childEnvironment(request.extraEnv);
  if (request.signal?.aborted) throw new Error(CANCELLED);
  if (await canConnect(localPort)) {
    throw new Error(`127.0.0.1:${localPort} is already accepting connections`);
  }
  if (request.signal?.aborted) throw new Error(CANCELLED);

  const child = spawn(sshPath, forwardArgs(localPort, remotePort, startupTimeoutMs, host), {
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    env,
    windowsHide: true,
  });
  const owned = trackChild(child);
  const pid = owned.pid;
  if (pid === undefined || pid <= 1) {
    await owned.stop();
    throw new Error(`owned ssh forward failed to start${owned.detail() ? `: ${owned.detail()}` : ""}`);
  }

  const probe = request.probe ?? canConnect;
  try {
    const deadline = Date.now() + startupTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (request.signal?.aborted) throw new Error(CANCELLED);
      if (owned.exited) {
        throw new Error(
          `owned ssh forward exited before 127.0.0.1:${localPort} was accepting (${owned.detail() || "no status"})`,
        );
      }
      const open = await probe(localPort);
      if (request.signal?.aborted) throw new Error(CANCELLED);
      if (owned.exited) {
        throw new Error(
          `owned ssh forward exited before it was connected (${owned.detail() || "no status"})`,
        );
      }
      if (Date.now() >= deadline) break;
      if (open) {
        ready = true;
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(20, remaining), request.signal);
    }
    if (!ready) {
      if (request.signal?.aborted) throw new Error(CANCELLED);
      if (owned.exited) {
        throw new Error(
          `owned ssh forward exited before 127.0.0.1:${localPort} was accepting (${owned.detail() || "no status"})`,
        );
      }
      throw new Error(
        `owned ssh forward timed out before 127.0.0.1:${localPort} accepted a connection`,
      );
    }
    if (request.signal?.aborted) throw new Error(CANCELLED);
    if (owned.exited) {
      throw new Error(
        `owned ssh forward exited before it was connected (${owned.detail() || "no status"})`,
      );
    }
  } catch (error) {
    await owned.stop();
    throw error;
  }

  return {
    pid,
    localHost: "127.0.0.1",
    localPort,
    remoteHost: "127.0.0.1",
    remotePort,
    connected: () => !owned.exited && !owned.stopping,
    close: () => owned.stop(),
  };
}
