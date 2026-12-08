import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { parseRef } from "./snapshot.js";
import { redactInventoryUrl } from "./url.js";
import type { RefMap } from "./types.js";

/**
 * Stock Safari via safaridriver (W3C WebDriver on loopback).
 *
 * The driver process and the WebDriver session are the only resources this
 * module creates. Close deletes the session and signals that safaridriver pid.
 * It does not signal Safari, and it does not walk child processes: safaridriver
 * may launch Safari, and a tree kill would be able to hit that process.
 *
 * safaridriver --enable, Develop > Allow Remote Automation, and launching Safari
 * are operator steps. This module never runs them.
 */

export const DEFAULT_SAFARIDRIVER = "/usr/bin/safaridriver";
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

/**
 * safaridriver pids this process spawned. The reaper must not ledger them:
 * a ledger kill walks descendants, and a descendant can be Safari.
 */
export const protectedRealSafariPids = new Set<number>();

/** Set synchronously before the first await of a spawn, so two creates cannot both pass. */
let safariSpawnClaimed = false;

function claimRealSafariSpawn(): void {
  if (safariSpawnClaimed || protectedRealSafariPids.size > 0) {
    throw new Error(
      "real-safari already has a safaridriver in this process. Safari hosts one WebDriver session at a time, so bp will not start or attach another safaridriver.",
    );
  }
  safariSpawnClaimed = true;
}

function releaseRealSafariSpawnClaim(): void {
  safariSpawnClaimed = false;
}

/** Tests clear this after a failed connect. Production close() releases it too. */
export function resetRealSafariSpawnClaim(): void {
  safariSpawnClaimed = false;
}

export interface RealSafariLaunchOptions {
  sessionName?: string;
  /** safaridriver listen port. Never 0: this driver's --help says port 0 selects a default port. */
  port?: number;
  /** http://127.0.0.1:<port> for tests. When set, no safaridriver process is spawned. */
  baseUrl?: string;
  safaridriverBin?: string;
  startupTimeoutMs?: number;
  commandTimeoutMs?: number;
  maxResponseBytes?: number;
}

export interface OwnedSafariDriver {
  pid: number;
  hasExited(): boolean;
  exitCode(): number | null;
  exited: Promise<number | null>;
  kill(): Promise<void>;
}

export interface RealSafariDeps {
  spawnDriver?: (bin: string, port: number) => OwnedSafariDriver;
  allocatePort?: () => Promise<number>;
  /**
   * Proves pid is the process listening on 127.0.0.1:port.
   * Tests pass this when the HTTP server is not the fake driver pid.
   * Production uses safariListenerIsPid.
   */
  confirmListener?: (port: number, pid: number) => Promise<boolean>;
}

export interface RealSafariSnapshotResult {
  title: string;
  url: string;
  tree: string;
  refs: RefMap;
}

export interface RealSafariScrollResult {
  deltaX: number;
  deltaY: number;
  scrollX: number;
  scrollY: number;
}

export interface RealSafariTabInfo {
  index: number;
  url: string;
  active: boolean;
}

export interface RealSafariSession {
  kind: "real-safari";
  baseUrl: string;
  sessionId: string;
  ownedPid?: number;
  currentUrl: () => string;
  navigate(url: string): Promise<{ url: string }>;
  navigateBack(): Promise<{ url: string }>;
  getText(selector?: string, refMap?: RefMap, timeoutMs?: number): Promise<{ title: string; url: string; text: string }>;
  snapshot(options?: {
    interactive?: boolean;
    compact?: boolean;
    maxDepth?: number;
    selector?: string;
  }): Promise<RealSafariSnapshotResult>;
  evaluate(script: string): Promise<unknown>;
  click(selector: string, refMap: RefMap, timeoutMs?: number): Promise<void>;
  type(selector: string, text: string, submit: boolean, refMap: RefMap, timeoutMs?: number): Promise<void>;
  fillForm(fields: Array<{ selector: string; value: string }>, refMap: RefMap, timeoutMs?: number): Promise<void>;
  pressKey(key: string): Promise<void>;
  hover(selector: string, refMap: RefMap, timeoutMs?: number): Promise<void>;
  scroll(options?: {
    direction?: "up" | "down" | "left" | "right";
    dx?: number;
    dy?: number;
    amount?: number;
    selector?: string;
    refMap?: RefMap;
    timeoutMs?: number;
  }): Promise<RealSafariScrollResult>;
  waitFor(options: {
    selector?: string;
    state?: "attached" | "detached" | "visible" | "hidden";
    refMap?: RefMap;
    timeoutMs?: number;
  }): Promise<void>;
  screenshot(options?: { fullPage?: boolean }): Promise<Buffer>;
  resize(width: number, height: number): Promise<void>;
  tabs(options?: {
    action?: "list" | "new" | "switch" | "close";
    index?: number;
    url?: string;
  }): Promise<{ text: string; data?: RealSafariTabInfo[] }>;
  close(): Promise<void>;
}

interface ElementTarget {
  css: string;
  ref?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** argv for one owned safaridriver. Port 0 is rejected because --help maps it to a default port. */
export function safariDriverArgs(port: number): string[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `safaridriver port must be an integer from 1 to 65535 (got ${String(port)}). ` +
        "Port 0 is not used: safaridriver --help says port 0 selects a default port.",
    );
  }
  return ["--port", String(port)];
}

export function safariSetupHint(sessionName?: string): string {
  const retry = sessionName
    ? `bp session create ${sessionName} --browser real-safari`
    : "bp session create <name> --browser real-safari";
  return (
    "bp did not run safaridriver --enable and did not change Safari settings. " +
    "Remote automation stays off until the operator turns on Develop > Allow Remote Automation, " +
    "or runs safaridriver --enable once (that command asks for an admin password and exits). " +
    `Then retry ${retry}.`
  );
}

export function formatSafariSessionError(driverMessage: string, sessionName?: string): string {
  const setup = /remote automation|allow remote automation|not enabled|authentication|unauthorized/i.test(driverMessage);
  const lead = setup
    ? "Safari refused the WebDriver session because remote automation is not allowed."
    : "Safari WebDriver session was not created.";
  const hint = setup ? ` ${safariSetupHint(sessionName)}` : " bp did not change Safari settings.";
  return `${lead}${hint} Driver said: ${driverMessage}`;
}

/** Accept only http://127.0.0.1:<port> with no userinfo, path, query, or hash. */
export function validateLoopbackHttpBase(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid Safari WebDriver URL: ${baseUrl}`);
  }
  if (parsed.protocol !== "http:") {
    throw new Error(`real-safari connects only over http:// on 127.0.0.1 (got protocol '${parsed.protocol}')`);
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new Error(`real-safari connects only to 127.0.0.1 (got host '${parsed.hostname}')`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("real-safari refuses userinfo in the WebDriver URL");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new Error(`real-safari refuses a WebDriver base path (got '${parsed.pathname}')`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error("real-safari refuses a query or hash on the WebDriver URL");
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`real-safari requires a TCP port 1-65535 on 127.0.0.1 (got '${parsed.port}')`);
  }
  return `http://127.0.0.1:${port}`;
}

export async function allocateLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!Number.isInteger(port) || port < 1) {
    throw new Error("could not allocate a 127.0.0.1 port for safaridriver");
  }
  return port;
}

function defaultSpawnDriver(bin: string, port: number): OwnedSafariDriver {
  const args = safariDriverArgs(port);
  const child: ChildProcess = spawn(bin, args, { stdio: "ignore" });
  if (child.pid === undefined || child.pid <= 1) {
    throw new Error(`failed to spawn safaridriver at ${bin}`);
  }
  let exitCode: number | null = null;
  let didExit = false;
  let fail: Error | undefined;
  let resolveExit: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>((resolve) => {
    resolveExit = resolve;
  });
  const finish = (code: number | null, error?: Error) => {
    if (didExit) return;
    didExit = true;
    exitCode = code;
    fail = error;
    resolveExit(code);
  };
  child.once("exit", (code) => finish(code));
  child.once("error", (error) => finish(null, error));
  const pid = child.pid;
  return {
    pid,
    hasExited: () => didExit,
    exitCode: () => exitCode,
    exited,
    async kill() {
      if (didExit) {
        if (fail) throw fail;
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      const stopped = await Promise.race([exited.then(() => true), sleep(2_000).then(() => false)]);
      if (!stopped && !didExit) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        await Promise.race([exited, sleep(1_000)]);
      }
    },
  };
}

class WebDriverError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly status: number,
  ) {
    super(message);
    this.name = "WebDriverError";
  }
}

function endpoint(base: string, path: string): string {
  if (!path.startsWith("/") || path.includes("://") || path.includes("\\") || path.includes("?")) {
    throw new Error(`refusing WebDriver path '${path}'`);
  }
  const url = new URL(path, `${base}/`);
  const origin = new URL(base).origin;
  if (url.origin !== origin || url.username || url.password || url.search || url.hash) {
    throw new Error("real-safari refuses to leave the loopback session origin");
  }
  return url.toString();
}

function isSessionId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,200}$/.test(value);
}

function errorChain(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
      continue;
    }
    parts.push(String(current));
    break;
  }
  return parts.join(": ");
}

async function readBounded(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Safari WebDriver response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function connectRealSafari(
  options: RealSafariLaunchOptions = {},
  deps: RealSafariDeps = {},
): Promise<RealSafariSession> {
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const sessionName = options.sessionName;

  let owned: OwnedSafariDriver | undefined;
  let baseUrl: string;
  let listenPort: number | undefined;
  const spawning = options.baseUrl === undefined;
  if (spawning) claimRealSafariSpawn();
  try {
    if (options.baseUrl) {
      baseUrl = validateLoopbackHttpBase(options.baseUrl);
    } else {
      const port = options.port ?? (await (deps.allocatePort ?? allocateLoopbackPort)());
      listenPort = port;
      safariDriverArgs(port);
      const bin = options.safaridriverBin ?? DEFAULT_SAFARIDRIVER;
      owned = (deps.spawnDriver ?? defaultSpawnDriver)(bin, port);
      protectedRealSafariPids.add(owned.pid);
      baseUrl = validateLoopbackHttpBase(`http://127.0.0.1:${port}`);
    }
  } catch (error) {
    if (spawning) releaseRealSafariSpawnClaim();
    if (owned) {
      const pid = owned.pid;
      protectedRealSafariPids.delete(pid);
      await owned.kill().catch(() => undefined);
    }
    throw error;
  }

  const request = async (method: string, path: string, body: unknown, timeoutMs: number): Promise<unknown> => {
    const url = endpoint(baseUrl, path);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: body !== undefined ? { "content-type": "application/json; charset=utf-8" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      const message = errorChain(error);
      if (/redirect/i.test(message)) {
        throw new Error("real-safari refuses HTTP redirects from the WebDriver server");
      }
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new Error(`Safari WebDriver command timed out after ${timeoutMs}ms (${method} ${path})`);
      }
      throw new Error(`Safari WebDriver request failed (${method} ${path}): ${message}`);
    }
    const text = await readBounded(res, maxResponseBytes);
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`Safari WebDriver returned non-JSON (HTTP ${res.status}): ${text.slice(0, 180)}`);
      }
    }
    const value = parsed && typeof parsed === "object" && "value" in parsed ? (parsed as { value: unknown }).value : parsed;
    // A script result may be `{error: "..."}`. That is a WebDriver failure only when the HTTP status is not OK.
    if (!res.ok) {
      const errorValue = value && typeof value === "object" ? (value as { error?: unknown; message?: unknown }) : undefined;
      const code = typeof errorValue?.error === "string" ? errorValue.error : undefined;
      const message = typeof errorValue?.message === "string" && errorValue.message ? errorValue.message : `HTTP ${res.status}`;
      throw new WebDriverError(message, code, res.status);
    }
    return value;
  };

  const releaseOwned = async () => {
    if (spawning) releaseRealSafariSpawnClaim();
    if (!owned) return;
    const pid = owned.pid;
    try {
      await owned.kill();
    } finally {
      protectedRealSafariPids.delete(pid);
    }
  };

  try {
    if (owned) {
      if (listenPort === undefined) throw new Error("real-safari did not choose a port");
      await waitUntilReady(
        request,
        owned,
        startupTimeoutMs,
        sessionName,
        listenPort,
        deps.confirmListener ?? safariListenerIsPid,
      );
    }
    const created = await request(
      "POST",
      "/session",
      {
        capabilities: {
          alwaysMatch: {
            browserName: "safari",
            platformName: "mac",
          },
        },
      },
      startupTimeoutMs,
    );
    const sessionId = created && typeof created === "object" ? (created as { sessionId?: unknown }).sessionId : undefined;
    if (typeof sessionId !== "string" || !isSessionId(sessionId)) {
      throw new Error("Safari WebDriver returned no session id");
    }
    await request(
      "POST",
      `/session/${sessionId}/timeouts`,
      { implicit: 0, pageLoad: commandTimeoutMs, script: commandTimeoutMs },
      commandTimeoutMs,
    ).catch(() => {
      /* older responses still work with per-command HTTP timeouts */
    });
    let urlCache = "about:blank";
    try {
      const current = await request("GET", `/session/${sessionId}/url`, undefined, commandTimeoutMs);
      if (typeof current === "string") urlCache = current;
    } catch {
      /* a brand-new session may not have a URL yet */
    }
    const refCss = new Map<string, string>();
    let closed = false;

    const wd = async (method: string, path: string, body?: unknown, timeoutMs = commandTimeoutMs): Promise<unknown> => {
      if (closed) throw new Error("real-safari session is closed");
      return request(method, path, body, timeoutMs);
    };

    const rememberUrl = async (): Promise<string> => {
      const current = await wd("GET", `/session/${sessionId}/url`);
      if (typeof current !== "string") throw new Error("Safari WebDriver returned no URL");
      urlCache = current;
      return current;
    };

    const resolveTarget = (selector: string, refMap?: RefMap): ElementTarget => {
      const ref = parseRef(selector);
      if (!ref) return { css: selector };
      const css = refCss.get(ref);
      if (!css) {
        const known = refMap?.[ref];
        if (!known) throw new Error(`Unknown ref @${ref}. Run snapshot on this real-safari session first.`);
        throw new Error(`Ref @${ref} is missing a Safari selector. Run snapshot again on this real-safari session.`);
      }
      return { css, ref };
    };

    const findElement = async (selector: string, refMap: RefMap | undefined, timeoutMs: number): Promise<string> => {
      const target = resolveTarget(selector, refMap);
      const deadline = Date.now() + timeoutMs;
      let last = "element not found";
      while (true) {
        try {
          const value = await wd("POST", `/session/${sessionId}/element`, {
            using: "css selector",
            value: target.css,
          });
          return elementId(value);
        } catch (error) {
          if (!(error instanceof WebDriverError) || error.code !== "no such element") throw error;
          last = error.message;
          if (Date.now() >= deadline) break;
          await sleep(100);
        }
      }
      throw new Error(`Selector not found: ${selector} (${last})`);
    };

    const execute = async <T>(script: string, args: unknown[] = [], timeoutMs = commandTimeoutMs): Promise<T> => {
      const value = await wd("POST", `/session/${sessionId}/execute/sync`, { script, args }, timeoutMs);
      return value as T;
    };

    const session: RealSafariSession = {
      kind: "real-safari",
      baseUrl,
      sessionId,
      ownedPid: owned?.pid,
      currentUrl: () => urlCache,
      async navigate(url: string) {
        await wd("POST", `/session/${sessionId}/url`, { url });
        refCss.clear();
        return { url: await rememberUrl() };
      },
      async navigateBack() {
        await wd("POST", `/session/${sessionId}/back`, {});
        refCss.clear();
        return { url: await rememberUrl() };
      },
      async getText(selector?: string, refMap?: RefMap, timeoutMs = commandTimeoutMs) {
        const title = String((await wd("GET", `/session/${sessionId}/title`)) ?? "");
        const url = await rememberUrl();
        if (!selector) {
          const text = await execute<string>(
            "return document.body ? (document.body.innerText || '') : '';",
            [],
            timeoutMs,
          );
          return { title, url, text: String(text ?? "").trim() };
        }
        const element = await findElement(selector, refMap, timeoutMs);
        const text = await wd("GET", `/session/${sessionId}/element/${encodeURIComponent(element)}/text`);
        return { title, url, text: String(text ?? "").trim() };
      },
      async snapshot(snapshotOptions = {}) {
        const raw = await execute<SnapshotPayload>(SNAPSHOT_SCRIPT, [
          {
            interactive: snapshotOptions.interactive === true,
            compact: snapshotOptions.compact === true,
            maxDepth: snapshotOptions.maxDepth,
            selector: snapshotOptions.selector,
          },
        ]);
        if (!raw || typeof raw.tree !== "string" || !Array.isArray(raw.refs)) {
          throw new Error("Safari snapshot returned an unexpected payload");
        }
        refCss.clear();
        const refs: RefMap = {};
        for (const item of raw.refs) {
          if (!item || typeof item.ref !== "string" || typeof item.role !== "string" || typeof item.css !== "string") continue;
          refCss.set(item.ref, item.css);
          refs[item.ref] = {
            role: item.role,
            ...(item.name ? { name: item.name } : {}),
            ...(typeof item.nth === "number" ? { nth: item.nth } : {}),
          };
        }
        const url = typeof raw.url === "string" ? raw.url : await rememberUrl();
        urlCache = url;
        return {
          title: typeof raw.title === "string" ? raw.title : "",
          url,
          tree: raw.tree,
          refs,
        };
      },
      async evaluate(script: string) {
        return wd("POST", `/session/${sessionId}/execute/async`, {
          script: EVAL_SCRIPT,
          args: [script],
        });
      },
      async click(selector, refMap, timeoutMs = 5_000) {
        const element = await findElement(selector, refMap, timeoutMs);
        await wd("POST", `/session/${sessionId}/element/${encodeURIComponent(element)}/click`, {});
        refCss.clear();
        await rememberUrl().catch(() => undefined);
      },
      async type(selector, text, submit, refMap, timeoutMs = 5_000) {
        const element = await findElement(selector, refMap, timeoutMs);
        const encoded = encodeURIComponent(element);
        await wd("POST", `/session/${sessionId}/element/${encoded}/clear`, {});
        await wd("POST", `/session/${sessionId}/element/${encoded}/value`, { text });
        if (submit) await session.pressKey("Enter");
      },
      async fillForm(fields, refMap, timeoutMs = 5_000) {
        for (const field of fields) {
          const element = await findElement(field.selector, refMap, timeoutMs);
          await wd("POST", `/session/${sessionId}/element/${encodeURIComponent(element)}/clear`, {}).catch(() => undefined);
          await wd("POST", `/session/${sessionId}/element/${encodeURIComponent(element)}/value`, { text: field.value });
        }
      },
      async pressKey(key: string) {
        const actions = keyChord(key);
        await wd("POST", `/session/${sessionId}/actions`, { actions });
        await wd("DELETE", `/session/${sessionId}/actions`);
      },
      async hover(selector, refMap, timeoutMs = 5_000) {
        const element = await findElement(selector, refMap, timeoutMs);
        await wd("POST", `/session/${sessionId}/actions`, {
          actions: [
            {
              type: "pointer",
              id: "bp-mouse",
              parameters: { pointerType: "mouse" },
              actions: [
                { type: "pointerMove", duration: 0, x: 0, y: 0, origin: { [ELEMENT_KEY]: element } },
              ],
            },
          ],
        });
        await wd("DELETE", `/session/${sessionId}/actions`);
      },
      async scroll(scrollOptions = {}) {
        const amount = scrollOptions.amount ?? 600;
        let deltaX = scrollOptions.dx ?? 0;
        let deltaY = scrollOptions.dy ?? 0;
        if (scrollOptions.dx === undefined && scrollOptions.dy === undefined) {
          const direction = scrollOptions.direction ?? "down";
          if (direction === "down") deltaY = amount;
          else if (direction === "up") deltaY = -amount;
          else if (direction === "right") deltaX = amount;
          else if (direction === "left") deltaX = -amount;
          else throw new Error(`direction must be one of up|down|left|right, got: ${direction}`);
        }
        if (scrollOptions.selector) {
          const element = await findElement(scrollOptions.selector, scrollOptions.refMap, scrollOptions.timeoutMs ?? 5_000);
          const pos = await execute<{ scrollX?: number; scrollY?: number }>(
            "const el = arguments[0]; const dx = Number(arguments[1]) || 0; const dy = Number(arguments[2]) || 0; if (!el || typeof el.scrollBy !== 'function') throw new Error('element is not scrollable'); el.scrollBy(dx, dy); return { scrollX: el.scrollLeft || 0, scrollY: el.scrollTop || 0 };",
            [{ [ELEMENT_KEY]: element }, deltaX, deltaY],
          );
          return {
            deltaX,
            deltaY,
            scrollX: Number(pos?.scrollX ?? 0),
            scrollY: Number(pos?.scrollY ?? 0),
          };
        }
        const pos = await execute<{ scrollX?: number; scrollY?: number }>(
          "window.scrollBy(arguments[0], arguments[1]); return { scrollX: window.scrollX, scrollY: window.scrollY };",
          [deltaX, deltaY],
        );
        return {
          deltaX,
          deltaY,
          scrollX: Number(pos?.scrollX ?? 0),
          scrollY: Number(pos?.scrollY ?? 0),
        };
      },
      async waitFor(waitOptions) {
        const timeoutMs = waitOptions.timeoutMs ?? commandTimeoutMs;
        const state = waitOptions.state ?? "visible";
        const deadline = Date.now() + timeoutMs;
        if (!waitOptions.selector) {
          while (true) {
            const ready = await execute<string>("return document.readyState;");
            if (ready === "complete" || ready === "interactive") return;
            if (Date.now() >= deadline) throw new Error(`Timed out waiting for page load (${timeoutMs}ms)`);
            await sleep(100);
          }
        }
        const target = resolveTarget(waitOptions.selector, waitOptions.refMap);
        while (true) {
          const presence = await execute<"missing" | "hidden" | "visible">(PRESENCE_SCRIPT, [target.css]);
          const ok =
            (state === "attached" && presence !== "missing") ||
            (state === "detached" && presence === "missing") ||
            (state === "visible" && presence === "visible") ||
            (state === "hidden" && presence !== "visible");
          if (ok) return;
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for '${waitOptions.selector}' to be ${state} (${timeoutMs}ms)`);
          }
          await sleep(100);
        }
      },
      async screenshot(shotOptions = {}) {
        if (shotOptions.fullPage) {
          throw new Error(
            "fullPage screenshots are not supported for real-safari sessions (safaridriver's screenshot endpoint returns the viewport)",
          );
        }
        const value = await wd("GET", `/session/${sessionId}/screenshot`);
        if (typeof value !== "string" || value.length === 0) {
          throw new Error("Safari WebDriver returned an empty screenshot");
        }
        return Buffer.from(value, "base64");
      },
      async resize(width: number, height: number) {
        if (!Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) {
          throw new Error(`width and height must be non-negative numbers (got ${width}x${height})`);
        }
        await wd("POST", `/session/${sessionId}/window/rect`, { width, height });
      },
      async tabs(tabOptions = {}) {
        const action = tabOptions.action ?? "list";
        if (action === "new") {
          throw new Error(
            "tabs new is not supported for real-safari sessions (the Safari 12+ WebDriver command table has no New Window endpoint, and this Safari 27 driver is covered by that table)",
          );
        }
        const handles = await windowHandles(wd, sessionId);
        const current = String(await wd("GET", `/session/${sessionId}/window`));
        if (action === "list") {
          const rows: RealSafariTabInfo[] = [];
          for (let index = 0; index < handles.length; index++) {
            if (handles[index] !== current) {
              await wd("POST", `/session/${sessionId}/window`, { handle: handles[index] });
            }
            const raw = String(await wd("GET", `/session/${sessionId}/url`));
            rows.push({ index, url: redactInventoryUrl(raw), active: handles[index] === current });
          }
          if (handles.includes(current)) {
            await wd("POST", `/session/${sessionId}/window`, { handle: current });
          }
          await rememberUrl().catch(() => undefined);
          const lines = rows.map((row) => `${row.index}: ${row.url}${row.active ? " (active)" : ""}`);
          return { text: `Tabs (${rows.length}):\n${lines.join("\n")}`, data: rows };
        }
        const index = tabOptions.index;
        if (index === undefined || !Number.isInteger(index) || index < 0 || index >= handles.length) {
          throw new Error(`Invalid tab index. Valid range: 0-${Math.max(0, handles.length - 1)}`);
        }
        if (action === "switch") {
          await wd("POST", `/session/${sessionId}/window`, { handle: handles[index] });
          refCss.clear();
          const url = redactInventoryUrl(await rememberUrl());
          return { text: `Switched to tab ${index}: ${url}` };
        }
        if (action === "close") {
          if (handles.length === 1) throw new Error("Cannot close the last tab");
          await wd("POST", `/session/${sessionId}/window`, { handle: handles[index] });
          const closedHandles = (await wd("DELETE", `/session/${sessionId}/window`)) as unknown;
          const remaining = Array.isArray(closedHandles) ? closedHandles.map(String) : handles.filter((_, i) => i !== index);
          refCss.clear();
          if (remaining.length > 0) {
            await wd("POST", `/session/${sessionId}/window`, { handle: remaining[0] });
          }
          await rememberUrl().catch(() => undefined);
          return { text: `Closed tab ${index}` };
        }
        throw new Error(`Unknown tabs action '${action}'`);
      },
      async close() {
        if (closed) return;
        closed = true;
        try {
          await request("DELETE", `/session/${sessionId}`, undefined, commandTimeoutMs);
        } catch {
          /* the driver may already be gone; still stop the process we spawned */
        }
        await releaseOwned();
        owned = undefined;
      },
    };
    return session;
  } catch (error) {
    await releaseOwned();
    if (error instanceof WebDriverError && (error.code === "session not created" || error.status === 401 || error.status === 403)) {
      throw new Error(formatSafariSessionError(error.message, sessionName));
    }
    throw error;
  }
}

/** True when pid is listening on 127.0.0.1:port, or on a wildcard that includes it. */
export function safariListenerIsPid(port: number, pid: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(
      "/usr/sbin/lsof",
      ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"],
      { timeout: 2_000 },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        resolve(lsofShowsListener(String(stdout), port, pid));
      },
    );
  });
}

function lsofShowsListener(stdout: string, port: number, pid: number): boolean {
  let current: number | null = null;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("p")) {
      const parsed = Number(line.slice(1));
      current = Number.isInteger(parsed) ? parsed : null;
      continue;
    }
    if (current === pid && line.startsWith("n") && loopbackListenName(line.slice(1), port)) return true;
  }
  return false;
}

function loopbackListenName(name: string, port: number): boolean {
  const suffix = `:${port}`;
  if (!name.endsWith(suffix)) return false;
  const host = name.slice(0, -suffix.length);
  return host === "127.0.0.1" || host === "0.0.0.0" || host === "*";
}

async function waitUntilReady(
  request: (method: string, path: string, body: unknown, timeoutMs: number) => Promise<unknown>,
  owned: OwnedSafariDriver,
  timeoutMs: number,
  sessionName: string | undefined,
  port: number,
  confirmListener: (port: number, pid: number) => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "safaridriver did not answer /status";
  const refuseOtherDriver = (): never => {
    throw new Error(
      `safaridriver exited before it was ready (code ${String(owned.exitCode())}). bp will not attach to another driver on that port. ${safariSetupHint(sessionName)}`,
    );
  };
  while (Date.now() < deadline) {
    if (owned.hasExited()) {
      throw new Error(
        `safaridriver exited before it was ready (code ${String(owned.exitCode())}). ${safariSetupHint(sessionName)}`,
      );
    }
    let ready = false;
    try {
      const status = await request("GET", "/status", undefined, Math.min(2_000, timeoutMs));
      ready = Boolean(status && typeof status === "object" && (status as { ready?: unknown }).ready === true);
      if (!ready) last = "safaridriver /status is not ready";
    } catch (error) {
      // The status response can belong to a driver that was already bound here.
      if (owned.hasExited()) refuseOtherDriver();
      last = error instanceof Error ? error.message : String(error);
    }
    if (ready) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (owned.hasExited()) refuseOtherDriver();
      // /status can be the process already bound here. Our driver may still be
      // starting, fail that bind, and exit after this response. Require the
      // listener pid before POST /session.
      const ours = await confirmListener(port, owned.pid).catch(() => false);
      if (owned.hasExited()) refuseOtherDriver();
      if (!ours) {
        throw new Error(
          `safaridriver pid ${owned.pid} is not listening on 127.0.0.1:${port}. bp will not attach to another driver on that port. ${safariSetupHint(sessionName)}`,
        );
      }
      return;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for safaridriver on loopback (${timeoutMs}ms). ${last}. ${safariSetupHint(sessionName)}`);
}

function elementId(value: unknown): string {
  if (!value || typeof value !== "object") throw new Error("Safari WebDriver returned no element");
  const id = (value as Record<string, unknown>)[ELEMENT_KEY];
  if (typeof id !== "string" || id.length === 0 || id.length > 500 || /[/?#\\]/.test(id)) {
    throw new Error("Safari WebDriver element id is missing");
  }
  return id;
}

async function windowHandles(
  wd: (method: string, path: string, body?: unknown) => Promise<unknown>,
  sessionId: string,
): Promise<string[]> {
  const value = await wd("GET", `/session/${sessionId}/window/handles`);
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("Safari WebDriver returned no window handles");
  }
  return value as string[];
}

const KEYS: Record<string, string> = {
  Enter: "\uE007",
  Tab: "\uE004",
  Escape: "\uE00C",
  Backspace: "\uE003",
  Delete: "\uE017",
  ArrowLeft: "\uE012",
  ArrowUp: "\uE013",
  ArrowRight: "\uE014",
  ArrowDown: "\uE015",
  Home: "\uE011",
  End: "\uE010",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
  Space: "\uE00D",
  Shift: "\uE008",
  Control: "\uE009",
  Alt: "\uE00A",
  Meta: "\uE03D",
};

function keyValue(name: string): string {
  if (KEYS[name]) return KEYS[name];
  if (name.length === 1) return name;
  throw new Error(`Unsupported key '${name}' for real-safari`);
}

function keyChord(combo: string): Array<Record<string, unknown>> {
  const parts = combo.split("+").filter((part) => part.length > 0);
  if (parts.length === 0) throw new Error("key must not be empty");
  const down = parts.map((part) => ({ type: "keyDown", value: keyValue(part) }));
  const up = parts.map((part) => ({ type: "keyUp", value: keyValue(part) })).reverse();
  return [{ type: "key", id: "bp-key", actions: [...down, ...up] }];
}

interface SnapshotRefPayload {
  ref?: string;
  role?: string;
  name?: string;
  nth?: number;
  css?: string;
}

interface SnapshotPayload {
  title?: string;
  url?: string;
  tree?: string;
  refs?: SnapshotRefPayload[];
}

const PRESENCE_SCRIPT = `
const selector = arguments[0];
const el = document.querySelector(selector);
if (!el) return "missing";
const style = getComputedStyle(el);
const rect = el.getBoundingClientRect();
const visible = style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
return visible ? "visible" : "hidden";
`;

const EVAL_SCRIPT = `
const callback = arguments[arguments.length - 1];
const source = arguments[0];
let value;
try {
  value = (0, eval)(source);
} catch (err) {
  throw err instanceof Error ? err : new Error(String(err));
}
Promise.resolve(value).then(callback, (err) => {
  throw err instanceof Error ? err : new Error(String(err));
});
`;

const SNAPSHOT_SCRIPT = `
const options = arguments[0] || {};
const interactiveOnly = options.interactive === true;
const compact = options.compact === true;
const maxDepth = typeof options.maxDepth === "number" ? options.maxDepth : 30;
const rootSelector = typeof options.selector === "string" && options.selector ? options.selector : null;
const maxNodes = 400;
const interactiveRoles = new Set(["button","link","textbox","checkbox","radio","combobox","listbox","menuitem","option","searchbox","slider","spinbutton","switch","tab"]);
function roleOf(el) {
  const explicit = el.getAttribute && el.getAttribute("role");
  if (explicit) return explicit;
  const tag = el.tagName ? el.tagName.toLowerCase() : "";
  if (tag === "a" && el.hasAttribute("href")) return "link";
  if (tag === "button") return "button";
  if (tag === "textarea" || tag === "select") return tag === "select" ? "combobox" : "textbox";
  if (tag === "input") {
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "button" || type === "submit" || type === "reset") return "button";
    if (type === "search") return "searchbox";
    if (["text","email","password","tel","url","number"].includes(type)) return "textbox";
    return null;
  }
  if (/^h[1-6]$/.test(tag)) return "heading";
  return null;
}
function nameOf(el) {
  const raw = el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("placeholder") || el.getAttribute("title") || "";
  const text = raw || (el.innerText || el.textContent || "");
  return String(text).replace(/\\s+/g, " ").trim().slice(0, 80);
}
function cssPath(el) {
  const parts = [];
  let node = el;
  while (node && node.nodeType === 1 && node !== document.documentElement) {
    let part = node.tagName.toLowerCase();
    if (node.id) {
      parts.unshift(part + "#" + CSS.escape(node.id));
      break;
    }
    const parent = node.parentElement;
    if (parent) {
      const same = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
      if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
    }
    parts.unshift(part);
    node = parent;
  }
  return parts.join(" > ");
}
const root = rootSelector ? document.querySelector(rootSelector) : document.body;
if (!root) throw new Error("snapshot root not found");
const lines = [];
const refs = [];
const seen = new Map();
let count = 0;
function walk(el, depth) {
  if (!el || el.nodeType !== 1 || count >= maxNodes || depth > maxDepth) return;
  const role = roleOf(el);
  const name = nameOf(el);
  const interactive = role !== null && interactiveRoles.has(role);
  if (role && (interactive || !interactiveOnly)) {
    count += 1;
    const key = role + "\\n" + name;
    const nth = seen.get(key) || 0;
    seen.set(key, nth + 1);
    const ref = "e" + count;
    refs.push({ ref, role, name, nth, css: cssPath(el) });
    const pad = "  ".repeat(depth);
    const shown = name ? role + ' "' + name.replace(/"/g, "'") + '"' : role;
    lines.push(pad + "- " + shown + " [ref=" + ref + "]");
  } else if (!interactiveOnly && !compact && name && el.children.length === 0) {
    lines.push("  ".repeat(depth) + "- text: " + name);
  }
  for (const child of el.children) walk(child, depth + 1);
}
walk(root, 0);
return { title: document.title, url: location.href, tree: lines.join("\\n"), refs };
`;
