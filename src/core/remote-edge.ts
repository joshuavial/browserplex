import type { RealChromeHooks, RealChromeSession } from "./real-chrome.js";
import { connectRemoteLoopbackCdp, protectedRemoteLoopbackPids, type RemoteLoopbackLaunchOptions } from "./remote-loopback-cdp.js";

/** Same set as the shared loopback forward. A ledger kill walks descendants. */
export const protectedRemoteEdgePids = protectedRemoteLoopbackPids;

export type RemoteEdgeLaunchOptions = Omit<RemoteLoopbackLaunchOptions, "product">;

export interface RemoteEdgeSession {
  kind: "remote-edge";
  chrome: RealChromeSession;
  localWsUrl: string;
  /** Close owned targets, then the forward this session started. */
  close(): Promise<void>;
}

/**
 * Start an owned SSH forward and attach through the existing Chrome CDP proxy.
 * The only HTTP read is `http://127.0.0.1:<localPort>/json/version`, and that
 * read refuses redirects. The advertised WebSocket must be `ws://127.0.0.1`
 * with no user info before its path is rewritten onto the local forward.
 * A non-2xx response is a failure. This does not read a profile or start Edge.
 */
export async function connectRemoteEdge(
  options: RemoteEdgeLaunchOptions,
  hooks: RealChromeHooks = {},
): Promise<RemoteEdgeSession> {
  const session = await connectRemoteLoopbackCdp({ ...options, product: "remote-edge" }, hooks);
  return {
    kind: "remote-edge",
    chrome: session.chrome,
    localWsUrl: session.localWsUrl,
    close: session.close,
  };
}
