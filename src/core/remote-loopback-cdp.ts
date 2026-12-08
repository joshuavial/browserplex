import { connectRealChrome, defaultFetchJsonVersion, validateLoopbackCdpWsUrl, type RealChromeHooks, type RealChromeSession } from "./real-chrome.js";
import { startOwnedLoopbackForward, type OwnedLoopbackForward } from "./remote-transport.js";

/** Forward pids the daemon reaper must not ledger. A ledger kill walks descendants. */
export const protectedRemoteLoopbackPids = new Set<number>();

export type RemoteLoopbackProduct = "remote-edge" | "remote-chrome";

export interface RemoteLoopbackLaunchOptions {
  product: RemoteLoopbackProduct;
  /** Absolute SSH executable. There is no default. */
  sshPath: string;
  /** SSH destination token, such as `nuc` or `user@nuc`. Not a password or a shell command. */
  host: string;
  /** CDP port on the remote machine's 127.0.0.1. This module does not start a browser. */
  remotePort: number;
  /** Port bound on this machine's 127.0.0.1. */
  localPort: number;
  startupTimeoutMs?: number;
  sessionName?: string;
  signal?: AbortSignal;
  extraEnv?: Record<string, string>;
  /** Test seam. Production fetches `http://127.0.0.1:<localPort>/json/version` only. */
  fetchJsonVersion?: (url: string, timeoutMs: number) => Promise<{ status: number; body: string }>;
  /** Test seam. Production calls `connectRealChrome` with the rewritten loopback URL. */
  connectChrome?: (wsUrl: string, hooks: RealChromeHooks) => Promise<RealChromeSession>;
}

export interface RemoteLoopbackSession {
  chrome: RealChromeSession;
  localWsUrl: string;
  /** CDP `Browser` field when it is a single-line label. Not proof of a Windows install. */
  browserLabel?: string;
  /** Close owned targets, then the forward this session started. */
  close(): Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;

/** WHATWG URL hides the default ws port, so `:80` and an omitted port both report `""`. */
function wsPort(url: URL): number {
  if (url.port.length > 0) return Number(url.port);
  return url.protocol === "ws:" ? 80 : Number.NaN;
}

function browserLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.trim();
  // The CLI prints this string raw. C0/C1 controls and Unicode line breaks can rewrite the terminal.
  if (label.length === 0 || label.length > 200 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(label)) return undefined;
  return label;
}

function readVersion(
  body: string,
  localPort: number,
  remotePort: number,
  product: RemoteLoopbackProduct,
): { localWsUrl: string; browserLabel?: string } {
  let parsed: { webSocketDebuggerUrl?: unknown; Browser?: unknown };
  try {
    parsed = JSON.parse(body) as { webSocketDebuggerUrl?: unknown; Browser?: unknown };
  } catch {
    throw new Error(`${product} CDP endpoint did not return JSON`);
  }
  if (typeof parsed.webSocketDebuggerUrl !== "string" || parsed.webSocketDebuggerUrl.length === 0) {
    throw new Error(`${product} CDP endpoint did not advertise a WebSocket URL`);
  }
  let advertised: URL;
  try {
    advertised = new URL(parsed.webSocketDebuggerUrl);
  } catch {
    throw new Error(`${product} CDP endpoint advertised an invalid WebSocket URL`);
  }
  if (advertised.protocol !== "ws:" || advertised.hostname !== "127.0.0.1") {
    throw new Error(
      `${product} consumes only ws://127.0.0.1 (got '${advertised.protocol}//${advertised.hostname}')`,
    );
  }
  if (advertised.username.length > 0 || advertised.password.length > 0) {
    throw new Error(`${product} refuses a WebSocket URL that contains user info`);
  }
  const port = wsPort(advertised);
  if (!Number.isInteger(port) || port !== remotePort) {
    const shown = advertised.port.length > 0 ? advertised.port : (Number.isInteger(port) ? String(port) : "");
    throw new Error(
      `${product} CDP endpoint advertised port '${shown}', not remote port ${remotePort}`,
    );
  }
  if (!advertised.pathname || advertised.pathname === "/") {
    throw new Error(`${product} CDP endpoint advertised an empty WebSocket path`);
  }
  return {
    localWsUrl: validateLoopbackCdpWsUrl(
      `ws://127.0.0.1:${localPort}${advertised.pathname}${advertised.search}`,
    ),
    browserLabel: browserLabel(parsed.Browser),
  };
}

/**
 * Start an owned SSH forward and attach through the existing Chrome CDP proxy.
 * The only HTTP read is `http://127.0.0.1:<localPort>/json/version`, and that
 * read refuses redirects. The advertised WebSocket must be `ws://127.0.0.1`
 * with no user info before its path is rewritten onto the local forward.
 * A non-2xx response is a failure. This does not read a profile or start a browser.
 */
export async function connectRemoteLoopbackCdp(
  options: RemoteLoopbackLaunchOptions,
  hooks: RealChromeHooks = {},
): Promise<RemoteLoopbackSession> {
  const product = options.product;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const forward = await startOwnedLoopbackForward({
    sshPath: options.sshPath,
    host: options.host,
    remotePort: options.remotePort,
    localPort: options.localPort,
    startupTimeoutMs,
    signal: options.signal,
    extraEnv: options.extraEnv,
  });
  if (forward.pid > 1) protectedRemoteLoopbackPids.add(forward.pid);

  const stopForward = async () => {
    protectedRemoteLoopbackPids.delete(forward.pid);
    await forward.close();
  };

  try {
    const versionUrl = `http://127.0.0.1:${options.localPort}/json/version`;
    const fetchVersion = options.fetchJsonVersion ?? defaultFetchJsonVersion;
    let res: { status: number; body: string };
    try {
      res = await fetchVersion(versionUrl, startupTimeoutMs);
    } catch (err) {
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`${product} could not read ${versionUrl} (${cause || message})`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`${product} CDP endpoint at ${versionUrl} returned HTTP ${res.status}`);
    }
    const version = readVersion(res.body, options.localPort, options.remotePort, product);
    const connect = options.connectChrome ?? ((wsUrl, chromeHooks) => connectRealChrome(
      { wsUrl, sessionName: options.sessionName, startupTimeoutMs },
      chromeHooks,
    ));
    const chrome = await connect(version.localWsUrl, hooks);
    return {
      chrome,
      localWsUrl: version.localWsUrl,
      browserLabel: version.browserLabel,
      close: closeOwned(chrome, forward),
    };
  } catch (err) {
    await stopForward();
    throw err;
  }
}

function closeOwned(chrome: RealChromeSession, forward: OwnedLoopbackForward): () => Promise<void> {
  let closing: Promise<void> | undefined;
  return () => {
    if (closing) return closing;
    closing = (async () => {
      try {
        await chrome.close();
      } finally {
        protectedRemoteLoopbackPids.delete(forward.pid);
        await forward.close();
      }
    })();
    return closing;
  };
}
