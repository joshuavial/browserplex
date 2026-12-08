import type { RealChromeHooks, RealChromeSession } from "./real-chrome.js";
import { connectRemoteLoopbackCdp, protectedRemoteLoopbackPids, type RemoteLoopbackLaunchOptions } from "./remote-loopback-cdp.js";

/** Same set as the Edge forward. A ledger kill walks descendants. */
export const protectedRemoteEdgePids = protectedRemoteLoopbackPids;

export type RemoteChromeLaunchOptions = Omit<RemoteLoopbackLaunchOptions, "product">;

export interface RemoteChromeSession {
  kind: "remote-chrome";
  chrome: RealChromeSession;
  localWsUrl: string;
  /** CDP `Browser` field when present. Not proof of a Windows install. */
  browserLabel?: string;
  /** Close owned targets, then the forward this session started. */
  close(): Promise<void>;
}

/**
 * Start an owned SSH forward and attach through the existing Chrome CDP proxy.
 * This is not `real-chrome`: it does not read a profile, `DevToolsActivePort`,
 * or launch Chrome on this machine. The HTTP read and WebSocket rewrite rules
 * are the shared loopback helper.
 */
export async function connectRemoteChrome(
  options: RemoteChromeLaunchOptions,
  hooks: RealChromeHooks = {},
): Promise<RemoteChromeSession> {
  const session = await connectRemoteLoopbackCdp({ ...options, product: "remote-chrome" }, hooks);
  return {
    kind: "remote-chrome",
    chrome: session.chrome,
    localWsUrl: session.localWsUrl,
    browserLabel: session.browserLabel,
    close: session.close,
  };
}
