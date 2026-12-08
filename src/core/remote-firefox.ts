import { connectAttachedFirefox, type RealFirefoxSession } from "./real-firefox.js";
import { startOwnedLoopbackForward } from "./remote-transport.js";
import type { ConsoleMessage, NetworkRequest } from "./types.js";

export interface RemoteFirefoxLaunchOptions {
  /** Explicit absolute executable; no default SSH binary or credential/config inspection. */
  sshPath: string;
  host: string;
  remotePort: number;
  localPort: number;
  /** Total forward + BiDi startup budget, 1–120000 ms. Cleanup has its own bounded waits. */
  startupTimeoutMs?: number;
  /** Reserved for later session wiring; does not select a local profile. */
  sessionName?: string;
  /** Startup cancellation. Dispatched BiDi creates drain before owned cleanup. */
  signal?: AbortSignal;
  /** Explicit additions to the forward's minimal environment. */
  extraEnv?: Record<string, string>;
}

export interface RemoteFirefoxSession {
  kind: "remote-firefox";
  firefox: RealFirefoxSession;
  localWsUrl: string;
  /** Close owned BiDi contexts/session/socket, then only the owned forward. Idempotent. */
  close(): Promise<void>;
}

/** Attach to an already enabled remote Firefox through an explicitly requested owned forward. */
export async function connectRemoteFirefox(
  options: RemoteFirefoxLaunchOptions,
  buffers?: { consoleMessages: ConsoleMessage[]; networkRequests: NetworkRequest[] },
): Promise<RemoteFirefoxSession> {
  const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
  const deadline = Date.now() + startupTimeoutMs;
  const forward = await startOwnedLoopbackForward({
    sshPath: options.sshPath,
    host: options.host,
    remotePort: options.remotePort,
    localPort: options.localPort,
    startupTimeoutMs,
    signal: options.signal,
    extraEnv: options.extraEnv,
  });
  let firefox: RealFirefoxSession | undefined;
  try {
    if (options.signal?.aborted) throw new Error("Remote Firefox startup cancelled");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Remote Firefox startup timed out");
    const localWsUrl = `ws://127.0.0.1:${options.localPort}/session`;
    firefox = await connectAttachedFirefox({ wsUrl: localWsUrl, startupTimeoutMs: remaining, signal: options.signal }, buffers);
    if (options.signal?.aborted) throw new Error("Remote Firefox startup cancelled");
    if (!forward.connected()) throw new Error("Remote Firefox forward lost during startup");
    const attached = firefox;
    let closing: Promise<void> | undefined;
    return {
      kind: "remote-firefox",
      firefox: attached,
      localWsUrl,
      close() {
        if (closing) return closing;
        closing = (async () => {
          let primary: unknown;
          const forwardLost = !forward.connected();
          try { await attached.close(); } catch (err) { primary = err; }
          try { await forward.close(); } catch (err) {
            if (!primary) primary = err;
          }
          if (primary) throw primary;
          if (forwardLost) throw new Error("Remote Firefox forward lost; remote cleanup could not be confirmed");
        })();
        return closing;
      },
    };
  } catch (err) {
    let cleanupFailed = false;
    if (firefox) await firefox.close().catch(() => { cleanupFailed = true; });
    await forward.close().catch(() => { cleanupFailed = true; });
    if (cleanupFailed) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}; owned cleanup could not be confirmed`, { cause: err });
    }
    throw err;
  }
}
