import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseRef } from "./snapshot.js";
import { redactInventoryUrl } from "./url.js";
import type { ConsoleMessage, NetworkRequest, RefMap } from "./types.js";

export const DEFAULT_FIREFOX_APP_MAC = "/Applications/Firefox.app";
export const DEFAULT_BIDI_PORT = 9222;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;

/**
 * PIDs belonging to external user Firefox instances observed or relaunched by `real-firefox`.
 * Exported so the daemon process reaper explicitly excludes them from `browsers.json` and orphan kills.
 */
export const protectedRealFirefoxPids = new Set<number>();

/** bp could not take Firefox back out of remote (robot) mode; `session destroy` reports it. */
export class RealFirefoxRestoreError extends Error {}

/** Endpoints bp relaunched with --remote-debugging-port, with how many live bp sessions use each. */
const relaunchedEndpoints = new Map<string, { profileDir?: string; wasRunning: boolean; users: number }>();

export interface RealFirefoxLaunchOptions {
  /** Session name (used in actionable error hints). */
  sessionName?: string;
  /** Explicit WebDriver BiDi port on 127.0.0.1 (e.g. 9222). */
  port?: number;
  /** Explicit ws://127.0.0.1:<port>/session URL (primarily for tests). */
  wsUrl?: string;
  /** Explicit Firefox profile directory to inspect for WebDriverBiDiServer.json. */
  profileDir?: string;
  /**
   * Quit and restart Firefox with --remote-debugging-port when Firefox is running without it
   * (or start it when not running). NEVER happens unless explicitly true.
   */
  relaunch?: boolean;
  /** Override path to Firefox.app or firefox binary for process detection / --relaunch. */
  firefoxApp?: string;
  /** Startup / relaunch wait budget in milliseconds. */
  startupTimeoutMs?: number;
}

export interface RealFirefoxDeps {
  /** Override Firefox root directory containing profiles.ini (for tests). */
  firefoxProfilesRoot?: string;
  /** Override `lsof` binary path used by `defaultFindProfileOwnerPids` (for tests). */
  lsofBin?: string;
  /** Return PIDs of running user Firefox main processes (no args/env read). */
  findRunningFirefoxPids?: (firefoxApp: string) => Promise<number[]>;
  /** Return PIDs holding the lock on a specific Firefox profile directory (no args/env read). */
  findProfileOwnerPids?: (profileDir: string, candidatePids?: number[]) => Promise<number[]>;
  /** Request a native graceful application quit (preserving sessionstore) for a running Firefox PID. */
  requestGracefulQuit?: (pid: number) => Promise<void>;
  /** Check whether a PID is still alive. */
  isPidAlive?: (pid: number) => boolean;
  /** Start Firefox inactive in the background with --remote-debugging-port <port>. */
  /** `port: null` starts Firefox normally, without --remote-debugging-port (used to undo a --relaunch). */
  startFirefoxBackground?: (firefoxApp: string, port: number | null, profileDir?: string) => Promise<void>;
}

export interface RealFirefoxSnapshotResult {
  title: string;
  url: string;
  tree: string;
  refs: RefMap;
}

export interface RealFirefoxScrollOptions {
  direction?: "up" | "down" | "left" | "right";
  dx?: number;
  dy?: number;
  amount?: number;
  selector?: string;
  refMap?: RefMap;
  timeoutMs?: number;
}

export interface RealFirefoxTabInfo {
  index: number;
  context: string;
  url: string;
  owned: boolean;
  active: boolean;
}

export interface RealFirefoxSession {
  kind: "real-firefox";
  wsUrl: string;
  sessionId: string;
  currentUrl: () => string;
  currentContext: () => string;
  ownedContexts: () => ReadonlySet<string>;
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  navigate(url: string): Promise<{ url: string }>;
  navigateBack(): Promise<{ url: string }>;
  getText(selector?: string, refMap?: RefMap, timeoutMs?: number): Promise<{ title: string; url: string; text: string }>;
  snapshot(options?: {
    interactive?: boolean;
    compact?: boolean;
    maxDepth?: number;
    selector?: string;
  }): Promise<RealFirefoxSnapshotResult>;
  evaluate(script: string): Promise<unknown>;
  click(selector: string, refMap: RefMap, timeoutMs?: number): Promise<void>;
  type(selector: string, text: string, submit: boolean, refMap: RefMap, timeoutMs?: number): Promise<void>;
  fillForm(fields: Array<{ selector: string; value: string }>, refMap: RefMap, timeoutMs?: number): Promise<void>;
  upload(selector: string, files: string[], refMap: RefMap, timeoutMs?: number): Promise<void>;
  pressKey(key: string): Promise<void>;
  hover(selector: string, refMap: RefMap, timeoutMs?: number): Promise<void>;
  scroll(options?: RealFirefoxScrollOptions): Promise<{ deltaX: number; deltaY: number; scrollX: number; scrollY: number }>;
  waitFor(options: {
    selector?: string;
    state?: "attached" | "detached" | "visible" | "hidden";
    refMap?: RefMap;
    timeoutMs?: number;
  }): Promise<void>;
  screenshot(options?: { fullPage?: boolean }): Promise<Buffer>;
  tabs(options?: {
    action?: "list" | "new" | "switch" | "close";
    index?: number;
    url?: string;
  }): Promise<{ text: string; data?: RealFirefoxTabInfo[] }>;
  close(): Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Validate that a WebDriver BiDi WebSocket URL targets 127.0.0.1 exclusively.
 * Rejects non-127.0.0.1 hosts (including 0.0.0.0, ::1, localhost, or remote hosts).
 */
export function validateLoopbackWsUrl(wsUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new Error(`Invalid WebDriver BiDi WebSocket URL: ${wsUrl}`);
  }
  if (parsed.protocol !== "ws:") {
    throw new Error(`real-firefox connects only over ws:// on 127.0.0.1 (got protocol '${parsed.protocol}')`);
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new Error(`real-firefox connects only to 127.0.0.1 (got host '${parsed.hostname}')`);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`real-firefox requires a valid TCP port 1-65535 on 127.0.0.1 (got '${parsed.port}')`);
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    parsed.pathname = "/session";
  }
  return parsed.toString();
}

export function buildLoopbackWsUrl(port: number, wsPath = "/session"): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`remoteDebuggingPort must be an integer between 1 and 65535 (got ${String(port)})`);
  }
  const normalizedPath = wsPath.startsWith("/") ? wsPath : `/${wsPath}`;
  return validateLoopbackWsUrl(`ws://127.0.0.1:${port}${normalizedPath}`);
}

function defaultFirefoxProfilesRoot(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Firefox");
  }
  return path.join(os.homedir(), ".mozilla", "firefox");
}

/** Parse Firefox profiles.ini to locate profile directories without reading any profile secrets. */
export function parseProfilesIni(iniContent: string, rootDir: string): string[] {
  const dirs: string[] = [];
  let currentPath: string | undefined;
  let isRelative = true;

  const flush = () => {
    if (currentPath) {
      const resolved = isRelative ? path.resolve(rootDir, currentPath) : path.resolve(currentPath);
      if (!dirs.includes(resolved)) dirs.push(resolved);
    }
    currentPath = undefined;
    isRelative = true;
  };

  for (const rawLine of iniContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      flush();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim();
    if (key === "path") currentPath = val;
    else if (key === "isrelative") isRelative = val !== "0";
  }
  flush();
  return dirs;
}

/**
 * Resolve a unique default profile directory from `profiles.ini` (`[Install*]` `Default=...`
 * first, else a sole `[Profile*]` with `Default=1`), returning `undefined` if ambiguous or absent.
 */
export function resolveDefaultProfileFromIni(iniContent: string, rootDir: string): string | undefined {
  const installDefaults = new Set<string>();
  const profileDefaults = new Set<string>();
  let section = "";
  let currentPath: string | undefined;
  let isRelative = true;
  let isDefault = false;
  let installDefault: string | undefined;

  const flush = () => {
    if (section.startsWith("install") && installDefault) {
      const resolved = path.isAbsolute(installDefault)
        ? path.resolve(installDefault)
        : path.resolve(rootDir, installDefault);
      installDefaults.add(resolved);
    } else if (section.startsWith("profile") && isDefault && currentPath) {
      const resolved = isRelative ? path.resolve(rootDir, currentPath) : path.resolve(currentPath);
      profileDefaults.add(resolved);
    }
    currentPath = undefined;
    isRelative = true;
    isDefault = false;
    installDefault = undefined;
  };

  for (const rawLine of iniContent.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      flush();
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim();
    if (section.startsWith("install") && key === "default") {
      installDefault = val;
    } else if (section.startsWith("profile")) {
      if (key === "path") currentPath = val;
      else if (key === "isrelative") isRelative = val !== "0";
      else if (key === "default") isDefault = val === "1";
    }
  }
  flush();

  if (installDefaults.size === 1) return installDefaults.values().next().value;
  if (installDefaults.size > 1) return undefined;
  if (profileDefaults.size === 1) return profileDefaults.values().next().value;
  return undefined;
}

async function clearStaleBidiServerFiles(profileDir: string): Promise<void> {
  await Promise.all([
    fs.rm(path.join(profileDir, "WebDriverBiDiServer.json"), { force: true }).catch(() => {}),
    fs.rm(path.join(profileDir, "DevToolsActivePort"), { force: true }).catch(() => {}),
  ]);
}

async function readProfileBidiEndpoint(profileDir: string): Promise<{ wsUrl: string; mtimeMs: number; locked: boolean } | null> {
  const locked = await fs
    .lstat(path.join(profileDir, ".parentlock"))
    .then(() => true)
    .catch(() =>
      fs
        .lstat(path.join(profileDir, "lock"))
        .then(() => true)
        .catch(() => false),
    );

  // Firefox 141+ writes WebDriverBiDiServer.json: { "ws_host": "127.0.0.1", "ws_port": 9222 }
  const bidiJsonPath = path.join(profileDir, "WebDriverBiDiServer.json");
  try {
    const [raw, st] = await Promise.all([fs.readFile(bidiJsonPath, "utf8"), fs.stat(bidiJsonPath)]);
    const parsed = JSON.parse(raw) as { ws_host?: unknown; ws_port?: unknown };
    const host = typeof parsed.ws_host === "string" ? parsed.ws_host : "127.0.0.1";
    if (host !== "127.0.0.1") {
      throw new Error(
        `Firefox profile '${profileDir}' exposed WebDriver BiDi on '${host}', not 127.0.0.1. Refusing non-loopback connection.`,
      );
    }
    const port = Number(parsed.ws_port);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { wsUrl: buildLoopbackWsUrl(port, "/session"), mtimeMs: st.mtimeMs, locked };
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("Refusing non-loopback")) {
      throw err;
    }
    // File absent or unreadable; try legacy DevToolsActivePort below.
  }

  // Legacy fallback: DevToolsActivePort (line 1 = port, line 2 = path)
  const devToolsPath = path.join(profileDir, "DevToolsActivePort");
  try {
    const [raw, st] = await Promise.all([fs.readFile(devToolsPath, "utf8"), fs.stat(devToolsPath)]);
    const lines = raw.trim().split(/\r?\n/);
    const port = Number(lines[0]);
    const wsPath = lines[1]?.trim() || "/session";
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { wsUrl: buildLoopbackWsUrl(port, wsPath), mtimeMs: st.mtimeMs, locked };
    }
  } catch {
    // Ignore absent file
  }

  return null;
}

async function listKnownProfileDirs(profilesRoot: string): Promise<string[]> {
  let profileDirs: string[] = [];
  try {
    const ini = await fs.readFile(path.join(profilesRoot, "profiles.ini"), "utf8");
    profileDirs = parseProfilesIni(ini, profilesRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  try {
    const profilesSubdir = path.join(profilesRoot, "Profiles");
    const entries = await fs.readdir(profilesSubdir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const full = path.resolve(profilesSubdir, entry.name);
        if (!profileDirs.includes(full)) profileDirs.push(full);
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  return profileDirs;
}

/**
 * Discover candidate loopback BiDi WebSocket URLs from an explicit option, a Firefox profile,
 * or Firefox's profiles.ini directory.
 */
export async function discoverBidiWsUrls(
  options: Pick<RealFirefoxLaunchOptions, "wsUrl" | "port" | "profileDir">,
  profilesRoot: string = defaultFirefoxProfilesRoot(),
): Promise<string[]> {
  if (options.wsUrl) {
    return [validateLoopbackWsUrl(options.wsUrl)];
  }
  if (options.port !== undefined) {
    return [buildLoopbackWsUrl(options.port, "/session")];
  }

  const candidates: Array<{ wsUrl: string; mtimeMs: number; locked: boolean }> = [];
  if (options.profileDir) {
    const found = await readProfileBidiEndpoint(path.resolve(options.profileDir));
    if (found) candidates.push(found);
    // When an explicit profileDir is passed (e.g. a throwaway test profile), do NOT fall back
    // to another profile's port or default 9222, which could attach to the wrong Firefox.
    return candidates.map((c) => c.wsUrl);
  }

  const profileDirs = await listKnownProfileDirs(profilesRoot);

  for (const dir of profileDirs) {
    const found = await readProfileBidiEndpoint(dir);
    if (found) candidates.push(found);
  }

  // Prefer locked (currently open) profiles first, then newest server file.
  candidates.sort((a, b) => {
    if (a.locked !== b.locked) return a.locked ? -1 : 1;
    return b.mtimeMs - a.mtimeMs;
  });

  const urls: string[] = [];
  for (const c of candidates) {
    if (!urls.includes(c.wsUrl)) urls.push(c.wsUrl);
  }
  const fallback = buildLoopbackWsUrl(DEFAULT_BIDI_PORT, "/session");
  if (!urls.includes(fallback)) urls.push(fallback);
  return urls;
}

async function resolveSystemExecutable(candidates: string[], fallback: string): Promise<string> {
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return fallback;
}

export interface FindProfileOwnerOptions {
  /** Explicit `lsof` binary path override (primarily for tests). */
  lsofBin?: string;
  /** Platform override (primarily for tests). */
  platform?: NodeJS.Platform;
  /** PATH string override (primarily for tests). */
  pathEnv?: string;
  /** Standard system search directories override (primarily for tests). */
  searchDirs?: string[];
}

/**
 * Resolve an executable absolute path to `lsof` without relying on `/usr/sbin` being on `PATH`
 * (`/usr/sbin/lsof` first on macOS; `/usr/bin/lsof`, `/bin/lsof`, `/usr/sbin/lsof`, `/sbin/lsof`,
 * and absolute `PATH` entries on Linux). Throws if `lsof` cannot be located or executed.
 */
export async function resolveLsofBinary(options: FindProfileOwnerOptions = {}): Promise<string> {
  if (options.lsofBin !== undefined) {
    const explicit = options.lsofBin.trim();
    if (!explicit) {
      throw new Error("Cannot verify Firefox profile lock owner: empty lsof binary path.");
    }
    try {
      await fs.access(explicit, fsConstants.X_OK);
      return explicit;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "unavailable";
      throw new Error(
        `Cannot verify Firefox profile lock owner: lsof binary '${explicit}' is not executable (${code}).`,
      );
    }
  }

  const platform = options.platform ?? process.platform;
  const fixedDirs =
    options.searchDirs ??
    (platform === "darwin"
      ? ["/usr/sbin", "/usr/bin", "/bin", "/sbin"]
      : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
  const pathDirs = (options.pathEnv ?? process.env.PATH ?? "")
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter((d) => d.length > 0 && path.isAbsolute(d));

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const dir of [...fixedDirs, ...pathDirs]) {
    const candidate = path.join(dir, "lsof");
    if (!seen.has(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
  }

  for (const candidate of candidates) {
    try {
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    `Cannot verify Firefox profile lock owner: 'lsof' executable not found (checked ${candidates.join(", ") || "no candidate directories"}).`,
  );
}

/**
 * Inspect running processes using ONLY `ps -axo pid=,ppid=,comm=` (never reads args or env)
 * to detect the main Firefox application process without matching Playwright/Camoufox binaries.
 */
export async function defaultFindRunningFirefoxPids(firefoxApp: string): Promise<number[]> {
  const expectedBinary = firefoxApp.endsWith(".app")
    ? path.join(firefoxApp, "Contents", "MacOS", "firefox")
    : firefoxApp;
  const psBin = await resolveSystemExecutable(["/bin/ps", "/usr/bin/ps"], "ps");

  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(psBin, ["-axo", "pid=,ppid=,comm="], { maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err) return reject(err);
      resolve(out);
    });
  });

  const matched: Array<{ pid: number; ppid: number }> = [];
  for (const rawLine of stdout.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const comm = match[3].trim();
    if (comm === expectedBinary || (process.platform !== "darwin" && path.basename(comm) === "firefox")) {
      matched.push({ pid, ppid });
    }
  }

  const pidSet = new Set(matched.map((m) => m.pid));
  return matched.filter((m) => !pidSet.has(m.ppid)).map((m) => m.pid);
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EPERM") return true;
    return false;
  }
}

async function runLsofForLock(
  lsofBin: string,
  args: string[],
  lockPath: string,
  timeoutMs: number,
): Promise<number[]> {
  const { err, stdout, stderr } = await new Promise<{
    err: (Error & { code?: number | string | null; killed?: boolean; signal?: NodeJS.Signals | null }) | null;
    stdout: string;
    stderr: string;
  }>((resolve) => {
    execFile(lsofBin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, out, errOut) => {
      resolve({
        err: error as (Error & { code?: number | string | null; killed?: boolean; signal?: NodeJS.Signals | null }) | null,
        stdout: out || "",
        stderr: errOut || "",
      });
    });
  });

  if (err) {
    const stderrTrimmed = stderr.trim();
    // `lsof` exits 1 with empty stderr when 0 files match (or when one of several `-p` PIDs
    // exited mid-check while still printing matching surviving PIDs to stdout). Any spawn error,
    // signal/timeout, exit code != 1, or diagnostic stderr on an existing lock file is a real error.
    const isCleanNoMatchOrPartialExit =
      err.code === 1 && !err.killed && !err.signal && stderrTrimmed.length === 0;

    if (!isCleanNoMatchOrPartialExit) {
      if (err.code === 1 && !err.killed && !err.signal) {
        const stillExists = await fs
          .access(lockPath)
          .then(() => true)
          .catch((accessErr) => {
            if ((accessErr as NodeJS.ErrnoException)?.code === "ENOENT") return false;
            throw accessErr;
          });
        if (!stillExists) {
          return [];
        }
      }
      const detail = (stderrTrimmed || err.message || `exit code ${String(err.code)}`).trim();
      throw new Error(`lsof ('${lsofBin}') failed inspecting '${lockPath}': ${detail}`);
    }
  }

  const trimmedOut = stdout.trim();
  if (!trimmedOut) return [];

  const found: number[] = [];
  for (const tok of trimmedOut.split(/\s+/)) {
    if (!/^\d+$/.test(tok)) {
      throw new Error(`Unexpected non-PID output from '${lsofBin}' for '${lockPath}': ${JSON.stringify(tok)}`);
    }
    const pid = Number(tok);
    if (Number.isInteger(pid) && pid > 0 && defaultIsPidAlive(pid)) {
      found.push(pid);
    }
  }
  return found;
}

/**
 * Determine which running PID(s) hold the lock on a specific Firefox profile directory,
 * using `<lsofBin> -n -P -w -a -p <candidatePids> -t <profileDir>/.parentlock` (and Linux `lock`
 * symlink fallback). Restricting `lsof` to `-p <candidatePids>` avoids a full-system macOS
 * `lsof` scan (~7-30s) and completes in <100ms while outputting ONLY numeric PIDs — never
 * reading process arguments or environment variables. Throws if `lsof` is missing or errors.
 */
export async function defaultFindProfileOwnerPids(
  profileDir: string,
  candidatePids?: number[],
  options: FindProfileOwnerOptions = {},
): Promise<number[]> {
  const lsofBin = await resolveLsofBinary(options);
  const realDir = await fs.realpath(profileDir).catch((err) => {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return path.resolve(profileDir);
    throw err;
  });
  const parentLockPath = path.join(realDir, ".parentlock");
  const pids = new Set<number>();

  const hasParentLock = await fs
    .access(parentLockPath)
    .then(() => true)
    .catch((err) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw err;
    });

  if (hasParentLock) {
    if (candidatePids !== undefined) {
      if (candidatePids.length > 0) {
        const validPids = candidatePids.filter((p) => Number.isInteger(p) && p > 0);
        if (validPids.length === 0) {
          throw new Error(`Invalid candidate Firefox PIDs: ${JSON.stringify(candidatePids)}`);
        }
        for (const pid of await runLsofForLock(
          lsofBin,
          ["-n", "-P", "-w", "-a", "-p", validPids.join(","), "-t", parentLockPath],
          parentLockPath,
          10_000,
        )) {
          pids.add(pid);
        }
      }
    } else {
      // Unfiltered inspection: try fast `-p` check against default Firefox PIDs first (<20ms),
      // then fall back to an unfiltered `lsof -t <parentLockPath>` scan so locks held by non-default
      // Firefox binaries (e.g. Firefox Nightly / Developer Edition / custom path) are never missed.
      const fastPids = (await defaultFindRunningFirefoxPids(DEFAULT_FIREFOX_APP_MAC)).filter(
        (p) => Number.isInteger(p) && p > 0,
      );
      if (fastPids.length > 0) {
        for (const pid of await runLsofForLock(
          lsofBin,
          ["-n", "-P", "-w", "-a", "-p", fastPids.join(","), "-t", parentLockPath],
          parentLockPath,
          10_000,
        )) {
          pids.add(pid);
        }
      }
      if (pids.size === 0) {
        for (const pid of await runLsofForLock(
          lsofBin,
          ["-n", "-P", "-w", "-t", parentLockPath],
          parentLockPath,
          30_000,
        )) {
          pids.add(pid);
        }
      }
    }
  }

  if (pids.size === 0) {
    try {
      const linkTarget = await fs.readlink(path.join(realDir, "lock"));
      const m = /:\+(\d+)$/.exec(linkTarget);
      if (m) {
        const pid = Number(m[1]);
        if (
          Number.isInteger(pid) &&
          pid > 0 &&
          defaultIsPidAlive(pid) &&
          (candidatePids === undefined || candidatePids.includes(pid))
        ) {
          pids.add(pid);
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "EINVAL") {
        throw err;
      }
    }
  }

  return Array.from(pids);
}

/**
 * Arm Firefox's built-in one-shot session restoration (`browser.sessionstore.resume_session_once`)
 * in `<profileDir>/prefs.js` right after a clean quit when `sessionstore.jsonlz4` is present.
 * Firefox restores open windows/tabs once on the next launch even when `browser.startup.page` is 1
 * (the default homepage mode), and automatically resets `resume_session_once` back to false.
 */
export async function armOneShotSessionRestore(profileDir: string): Promise<void> {
  const hasSavedSession = await fs
    .access(path.join(profileDir, "sessionstore.jsonlz4"))
    .then(() => true)
    .catch(() =>
      fs
        .access(path.join(profileDir, "sessionstore-backups", "recovery.jsonlz4"))
        .then(() => true)
        .catch(() => false),
    );
  if (!hasSavedSession) return;
  await fs.appendFile(
    path.join(profileDir, "prefs.js"),
    '\nuser_pref("browser.sessionstore.resume_session_once", true);\n',
    "utf8",
  );
}

const MACOS_QUIT_HELPER_SWIFT = [
  "import AppKit",
  "import Foundation",
  "guard CommandLine.arguments.count > 1, let rawPid = Int32(CommandLine.arguments[1]) else {",
  "  fputs(\"Missing pid argument\\n\", stderr)",
  "  exit(2)",
  "}",
  "for _ in 0..<40 {",
  "  if kill(rawPid, 0) != 0 { exit(0) }",
  "  if let app = NSRunningApplication(processIdentifier: rawPid) {",
  "    if app.terminate() { exit(0) }",
  "  }",
  "  Thread.sleep(forTimeInterval: 0.2)",
  "}",
  "fputs(\"NSRunningApplication.terminate() declined\\n\", stderr)",
  "exit(3)",
].join("\n");

let cachedMacQuitBinaryPromise: Promise<string> | undefined;

async function getMacGracefulQuitBinary(): Promise<string> {
  if (!cachedMacQuitBinaryPromise) {
    cachedMacQuitBinaryPromise = (async () => {
      const hash = createHash("sha256").update(MACOS_QUIT_HELPER_SWIFT).digest("hex").slice(0, 12);
      const helperDir = path.join(os.tmpdir(), "browserplex-real-firefox");
      await fs.mkdir(helperDir, { recursive: true });
      const binPath = path.join(helperDir, `graceful-quit-${hash}`);
      try {
        await fs.access(binPath);
        return binPath;
      } catch {
        // Compile once and atomically rename into place
      }
      const srcPath = path.join(helperDir, `graceful-quit-${hash}-${process.pid}.swift`);
      const tmpBinPath = path.join(helperDir, `graceful-quit-${hash}-${process.pid}.tmp`);
      const swiftcBin = await resolveSystemExecutable(["/usr/bin/swiftc"], "swiftc");
      await fs.writeFile(srcPath, MACOS_QUIT_HELPER_SWIFT, "utf8");
      try {
        await new Promise<void>((resolve, reject) => {
          execFile(swiftcBin, [srcPath, "-o", tmpBinPath], { timeout: 60_000 }, (err, _so, se) => {
            if (err) reject(new Error(`swiftc failed compiling graceful-quit helper: ${(se || err.message).trim()}`));
            else resolve();
          });
        });
        await fs.rename(tmpBinPath, binPath);
      } finally {
        await fs.rm(srcPath, { force: true }).catch(() => {});
        await fs.rm(tmpBinPath, { force: true }).catch(() => {});
      }
      return binPath;
    })().catch((err) => {
      cachedMacQuitBinaryPromise = undefined;
      throw err;
    });
  }
  return cachedMacQuitBinaryPromise;
}

/**
 * Request a clean application quit so Firefox writes sessionstore.jsonlz4 (`quit-application` /
 * `sessionstore-final-state-write-complete`) instead of triggering crash recovery.
 *
 * On macOS, SIGTERM terminates Firefox abruptly without running Cocoa's normal quit/sessionstore
 * sequence, whereas `NSRunningApplication(processIdentifier:)?.terminate()` invokes Cocoa's native
 * graceful quit directly by PID with zero `osascript`, `System Events`, or Accessibility grants.
 * On Linux, Firefox installs a SIGTERM handler connected to `nsAppStartup::Quit`.
 */
export async function defaultRequestGracefulQuit(pid: number): Promise<void> {
  if (!defaultIsPidAlive(pid)) return;
  if (process.platform === "darwin") {
    const helperBin = await getMacGracefulQuitBinary();
    await new Promise<void>((resolve, reject) => {
      execFile(helperBin, [String(pid)], { timeout: 15_000 }, (err, _stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        if (!defaultIsPidAlive(pid)) {
          resolve();
          return;
        }
        reject(new Error(`Graceful macOS quit for Firefox pid ${pid} failed: ${(stderr || err.message).trim()}`));
      });
    });
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already exited
  }
}

/**
 * Start Firefox inactive in the background without stealing focus and without leaving Firefox
 * as a direct child of the daemon process (so the daemon's orphan reaper never owns or kills it).
 */
export async function defaultStartFirefoxBackground(
  firefoxApp: string,
  port: number | null,
  profileDir?: string,
  extraArgs: string[] = [],
  openBin?: string,
): Promise<void> {
  const ffArgs = port === null ? [...extraArgs] : ["--remote-debugging-port", String(port), ...extraArgs];
  if (profileDir) {
    ffArgs.push("-profile", path.resolve(profileDir), "-no-remote");
  }
  if (process.platform === "darwin" && firefoxApp.endsWith(".app")) {
    const resolvedOpenBin = openBin ?? (await resolveSystemExecutable(["/usr/bin/open"], "open"));
    // When launching an explicit profile directory, pass `-n` so LaunchServices opens a new
    // background Firefox.app instance instead of handing the AppleEvent to an already-open profile.
    const openArgs = [
      "-g",
      ...(profileDir ? ["-n"] : []),
      "-a",
      firefoxApp,
      "--args",
      ...ffArgs,
    ];
    await new Promise<void>((resolve, reject) => {
      const child = spawn(resolvedOpenBin, openArgs, {
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`open ${openArgs.slice(0, 3).join(" ")} ${firefoxApp} exited with code ${String(code)}`));
      });
    });
    return;
  }

  // Double-fork via a short-lived Node helper so the launched binary is immediately reparented
  // to PID 1 (launchd/init) and is never a direct child of the browserplex daemon.
  const launcherScript = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.argv[1], process.argv.slice(2), { detached: true, stdio: 'ignore' });",
    "child.unref();",
  ].join(" ");
  await new Promise<void>((resolve, reject) => {
    const helper = spawn(process.execPath, ["-e", launcherScript, firefoxApp, ...ffArgs], {
      stdio: "ignore",
    });
    helper.once("error", reject);
    helper.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Background launcher for ${firefoxApp} exited with code ${String(code)}`));
    });
  });
}

// ---- WebDriver BiDi RemoteValue deserialization ----

export function deserializeBidiValue(remote: unknown): unknown {
  if (!remote || typeof remote !== "object") return remote;
  const r = remote as { type?: string; value?: unknown };
  switch (r.type) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "boolean":
    case "string":
      return r.value;
    case "number": {
      if (r.value === "NaN") return null;
      if (r.value === "-0") return 0;
      if (r.value === "Infinity") return Infinity;
      if (r.value === "-Infinity") return -Infinity;
      return r.value;
    }
    case "bigint":
      return `${String(r.value)}n`;
    case "date":
      return r.value;
    case "regexp": {
      const rx = r.value as { pattern?: string; flags?: string } | undefined;
      return `/${rx?.pattern ?? ""}/${rx?.flags ?? ""}`;
    }
    case "array":
    case "set": {
      if (!Array.isArray(r.value)) return [];
      return r.value.map((item) => deserializeBidiValue(item));
    }
    case "object":
    case "map": {
      if (!Array.isArray(r.value)) return {};
      const out: Record<string, unknown> = {};
      for (const entry of r.value as unknown[]) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const rawKey = entry[0];
        const key = typeof rawKey === "string" ? rawKey : String(deserializeBidiValue(rawKey));
        const val = deserializeBidiValue(entry[1]);
        if (val !== undefined) {
          out[key] = val;
        }
      }
      return out;
    }
    case "node": {
      const nodeVal = r.value as { localName?: string; nodeType?: number; nodeValue?: string } | undefined;
      return nodeVal?.localName ? `<${nodeVal.localName}>` : "[DOMNode]";
    }
    default:
      return `[${r.type ?? "RemoteObject"}]`;
  }
}

// ---- WebDriver BiDi key mapping ----

const BIDI_SPECIAL_KEYS: Record<string, string> = {
  Backspace: "\uE003",
  Tab: "\uE004",
  Clear: "\uE005",
  Return: "\uE006",
  Enter: "\uE007",
  Shift: "\uE008",
  ShiftLeft: "\uE008",
  Control: "\uE009",
  ControlLeft: "\uE009",
  Alt: "\uE00A",
  AltLeft: "\uE00A",
  Pause: "\uE00B",
  Escape: "\uE00C",
  Space: " ",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
  End: "\uE010",
  Home: "\uE011",
  ArrowLeft: "\uE012",
  Left: "\uE012",
  ArrowUp: "\uE013",
  Up: "\uE013",
  ArrowRight: "\uE014",
  Right: "\uE014",
  ArrowDown: "\uE015",
  Down: "\uE015",
  Insert: "\uE016",
  Delete: "\uE017",
  F1: "\uE031",
  F2: "\uE032",
  F3: "\uE033",
  F4: "\uE034",
  F5: "\uE035",
  F6: "\uE036",
  F7: "\uE037",
  F8: "\uE038",
  F9: "\uE039",
  F10: "\uE03A",
  F11: "\uE03B",
  F12: "\uE03C",
  Meta: "\uE03D",
  MetaLeft: "\uE03D",
  Command: "\uE03D",
  ControlOrMeta: process.platform === "darwin" ? "\uE03D" : "\uE009",
};

export function buildKeyChordActions(keySpec: string): Array<{ type: "keyDown" | "keyUp"; value: string }> {
  if (!keySpec) {
    throw new Error("Key must be a non-empty string");
  }
  const parts = keySpec === "+" ? ["+"] : keySpec.split("+").filter((p) => p.length > 0);
  const resolved = parts.map((part) => {
    if (BIDI_SPECIAL_KEYS[part] !== undefined) return BIDI_SPECIAL_KEYS[part];
    const chars = Array.from(part);
    if (chars.length === 1) return chars[0];
    throw new Error(`Unsupported key '${part}' in '${keySpec}'`);
  });

  const actions: Array<{ type: "keyDown" | "keyUp"; value: string }> = [];
  for (const code of resolved) {
    actions.push({ type: "keyDown", value: code });
  }
  for (let i = resolved.length - 1; i >= 0; i--) {
    actions.push({ type: "keyUp", value: resolved[i] });
  }
  return actions;
}

// ---- In-page DOM / ARIA helpers (serialized to BiDi script.callFunction, zero DOM mutation) ----

/**
 * Shared in-page helper source injected into `script.callFunction` declarations.
 * Uses a SINGLE shared recursive walker (`walkAccessibleTree`) for both `snapshot` and
 * `findByRefOrSelector` so `--selector` scoping, hidden-ancestor pruning, unnamed-control
 * matching (`name === (spec.name || "")`), and leaf-control recursion rules are 100% identical.
 */
export const IN_PAGE_ARIA_HELPERS = `
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "checkbox", "radio", "combobox", "listbox",
    "menuitem", "menuitemcheckbox", "menuitemradio", "option", "searchbox",
    "slider", "spinbutton", "switch", "tab", "treeitem"
  ]);
  const CONTENT_ROLES = new Set([
    "heading", "cell", "gridcell", "columnheader", "rowheader",
    "listitem", "article", "region", "main", "navigation"
  ]);
  const STRUCTURAL_ROLES = new Set([
    "generic", "group", "list", "table", "row", "rowgroup", "grid", "treegrid",
    "menu", "menubar", "toolbar", "tablist", "tree", "directory", "document",
    "application", "presentation", "none"
  ]);
  const LEAF_CONTROL_ROLES = new Set([
    "button", "textbox", "searchbox", "checkbox", "radio"
  ]);

  function isElementHiddenSelf(el) {
    if (!el || el.nodeType !== 1) return true;
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const style = window.getComputedStyle(el);
    return style.display === "none" || style.visibility === "hidden";
  }

  function hasHiddenAncestor(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (isElementHiddenSelf(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (hasHiddenAncestor(el)) return false;
    const style = window.getComputedStyle(el);
    if (Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function implicitRole(el) {
    const explicit = (el.getAttribute("role") || "").trim().split(/\\s+/)[0].toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button") return "button";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return el.multiple || el.size > 1 ? "listbox" : "combobox";
    if (tag === "option") return "option";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "hidden") return "none";
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return "searchbox";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      return "textbox";
    }
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "article") return "article";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    if (tag === "section") return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "generic";
    if (tag === "ul" || tag === "ol") return "list";
    if (tag === "li") return "listitem";
    if (tag === "table") return "table";
    if (tag === "tr") return "row";
    if (tag === "td") return "cell";
    if (tag === "th") return "columnheader";
    if (tag === "p") return "paragraph";
    if (tag === "img") return "img";
    return "generic";
  }

  function accessibleName(el, role) {
    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim().replace(/\\s+/g, " ");
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy.trim().split(/\\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => (n.innerText || n.textContent || "").trim())
        .filter(Boolean);
      if (parts.length) return parts.join(" ").replace(/\\s+/g, " ");
    }
    if (el.id) {
      try {
        const lbl = document.querySelector("label[for=" + JSON.stringify(el.id) + "]");
        if (lbl) {
          const t = (lbl.innerText || lbl.textContent || "").trim();
          if (t) return t.replace(/\\s+/g, " ");
        }
      } catch {}
    }
    const parentLabel = el.closest && el.closest("label");
    if (parentLabel && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) {
      const clone = parentLabel.cloneNode(true);
      for (const ctrl of clone.querySelectorAll("input,textarea,select")) ctrl.remove();
      const t = (clone.textContent || "").trim();
      if (t) return t.replace(/\\s+/g, " ");
    }
    if (el.tagName === "INPUT") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if ((t === "submit" || t === "button" || t === "reset") && el.value) {
        return String(el.value).trim().replace(/\\s+/g, " ");
      }
    }
    const placeholder = el.getAttribute("placeholder");
    if (placeholder && placeholder.trim()) return placeholder.trim().replace(/\\s+/g, " ");
    const alt = el.getAttribute("alt");
    if (alt && alt.trim()) return alt.trim().replace(/\\s+/g, " ");
    const title = el.getAttribute("title");
    if (INTERACTIVE_ROLES.has(role) || role === "heading" || role === "img") {
      const inner = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ");
      if (inner) return inner.slice(0, 200);
    }
    if (title && title.trim()) return title.trim().replace(/\\s+/g, " ");
    return "";
  }

  function resolveScopeRoot(scopeSelector) {
    if (scopeSelector) {
      const el = document.querySelector(scopeSelector);
      if (!el || hasHiddenAncestor(el)) return null;
      return el;
    }
    const root = document.body || document.documentElement;
    if (!root || hasHiddenAncestor(root)) return null;
    return root;
  }

  function walkAccessibleTree(root, opts, visitor) {
    const interactiveOnly = Boolean(opts && opts.interactive);
    const compact = Boolean(opts && opts.compact);
    const maxDepth = opts && typeof opts.maxDepth === "number" ? opts.maxDepth : null;

    function visit(el, depth) {
      if (!el || el.nodeType !== 1) return;
      if (isElementHiddenSelf(el)) return;
      if (maxDepth !== null && depth > maxDepth) return;

      const role = implicitRole(el);
      if (role === "none" || role === "presentation") {
        for (const child of el.children) visit(child, depth);
        return;
      }

      const isInteractive = INTERACTIVE_ROLES.has(role);
      const isContent = CONTENT_ROLES.has(role);
      const isStructural = STRUCTURAL_ROLES.has(role);
      const name = accessibleName(el, role);

      if (interactiveOnly) {
        if (isInteractive) {
          visitor({ el, role, name, depth: 0, shouldHaveRef: true, isParagraph: false });
        }
        if (!LEAF_CONTROL_ROLES.has(role)) {
          for (const child of el.children) visit(child, depth + 1);
        }
        return;
      }

      if (role === "generic" && !name) {
        for (const child of el.children) visit(child, depth);
        return;
      }

      if (role === "paragraph") {
        visitor({ el, role, name: "", depth, shouldHaveRef: false, isParagraph: true });
        return;
      }

      if (compact && isStructural && !name && el.children.length === 0) {
        return;
      }

      const shouldHaveRef = isInteractive || (isContent && Boolean(name));
      visitor({ el, role, name, depth, shouldHaveRef, isParagraph: false });

      if (LEAF_CONTROL_ROLES.has(role)) {
        return;
      }
      for (const child of el.children) {
        visit(child, depth + 1);
      }
    }

    visit(root, 0);
  }

  function findByRefOrSelector(spec) {
    if (spec.kind === "ref") {
      const root = resolveScopeRoot(spec.scopeSelector || null);
      if (!root) return { element: null, count: 0 };
      const expectedName = spec.name || "";
      const matches = [];
      walkAccessibleTree(
        root,
        {
          interactive: Boolean(spec.interactive),
          compact: Boolean(spec.compact),
          maxDepth: typeof spec.maxDepth === "number" ? spec.maxDepth : null,
        },
        ({ el, role, name, shouldHaveRef, isParagraph }) => {
          if (isParagraph || !shouldHaveRef) return;
          if (role === spec.role && name === expectedName) {
            matches.push(el);
          }
        },
      );
      const idx = typeof spec.nth === "number" ? spec.nth : 0;
      return { element: matches[idx] || null, count: matches.length };
    }
    const list = Array.from(document.querySelectorAll(spec.selector));
    const visibleMatch = list.find((el) => isVisible(el));
    return { element: visibleMatch || list[0] || null, count: list.length };
  }
`;

export const IN_PAGE_ELEMENT_TEXT_FN = `(spec) => {
              ${IN_PAGE_ARIA_HELPERS}
              const { element } = findByRefOrSelector(spec);
              if (!element) return { ok: false, title: document.title, url: location.href, text: "" };
              return {
                ok: true,
                title: document.title,
                url: location.href,
                text: (element.innerText ?? element.textContent ?? "").trim(),
              };
            }`;

export const IN_PAGE_PAGE_TEXT_FN = `() => ({
          title: document.title,
          url: location.href,
          text: document.body ? (document.body.innerText || "").trim() : "",
        })`;

export const IN_PAGE_SNAPSHOT_FN = `(opts) => {
          ${IN_PAGE_ARIA_HELPERS}
          const root = resolveScopeRoot(opts.selector);
          if (!root) {
            return { title: document.title, url: location.href, tree: "(empty)", refs: {} };
          }

          let refCounter = 0;
          const refs = {};
          const counts = new Map();
          const refsByKey = new Map();
          const lines = [];

          function track(role, name) {
            const ref = "e" + (++refCounter);
            const key = role + ":" + (name || "");
            const nth = counts.get(key) || 0;
            counts.set(key, nth + 1);
            const list = refsByKey.get(key) || [];
            list.push(ref);
            refsByKey.set(key, list);
            const entry = { role, nth };
            if (name) entry.name = name;
            if (opts.selector) entry.scopeSelector = opts.selector;
            if (opts.interactive) entry.interactive = true;
            if (opts.compact) entry.compact = true;
            if (typeof opts.maxDepth === "number") entry.maxDepth = opts.maxDepth;
            refs[ref] = entry;
            return { ref, nth };
          }

          walkAccessibleTree(root, opts, ({ el, role, name, depth, shouldHaveRef, isParagraph }) => {
            const indent = "  ".repeat(depth);
            if (isParagraph) {
              const txt = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ");
              if (txt) {
                lines.push(indent + "- paragraph: " + txt.slice(0, 300));
              }
              return;
            }

            let line = indent + "- " + role;
            if (name) line += " " + JSON.stringify(name);
            if (shouldHaveRef) {
              const { ref, nth } = track(role, name);
              line += " [ref=" + ref + "]";
              if (nth > 0) line += " [nth=" + nth + "]";
            }
            if (role === "heading") {
              const m = /^h([1-6])$/i.exec(el.tagName);
              if (m) line += " [level=" + m[1] + "]";
            }
            lines.push(line);
          });

          // Strip nth from non-duplicate role+name entries (matches snapshot.ts)
          for (const [, refList] of refsByKey.entries()) {
            if (refList.length <= 1) {
              for (const ref of refList) {
                delete refs[ref].nth;
              }
            }
          }

          const tree = lines.length > 0
            ? lines.join("\\n")
            : (opts.interactive ? "(no interactive elements)" : "(empty)");
          return { title: document.title, url: location.href, tree, refs };
        }`;

export const IN_PAGE_WAIT_FN = `(spec, desired) => {
            ${IN_PAGE_ARIA_HELPERS}
            const { element } = findByRefOrSelector(spec);
            if (desired === "attached") return Boolean(element);
            if (desired === "detached") return !element;
            if (desired === "visible") return Boolean(element && isVisible(element));
            if (desired === "hidden") return !element || !isVisible(element);
            return false;
          }`;

/**
 * Returns the matched node itself so BiDi can hand back a sharedId.
 * `callInPage` deserializes nodes and drops that id, which `input.setFiles` requires.
 * CSS file inputs are often hidden; `findByRefOrSelector` falls back to the first match.
 */
const FILE_INPUT_NODE_FN = `(spec) => {
  ${IN_PAGE_ARIA_HELPERS}
  const found = findByRefOrSelector(spec);
  return found.element;
}`;

function nodeSharedId(res: Record<string, unknown>, selector: string): string | undefined {
  if (res.type === "exception") {
    const details = res.exceptionDetails as { text?: string } | undefined;
    throw new Error(details?.text ?? "In-page script threw an exception");
  }
  if (res.type !== "success") {
    throw new Error(`Firefox script.callFunction failed while resolving "${selector}"`);
  }
  const remote = res.result;
  if (!remote || typeof remote !== "object") {
    throw new Error(`Firefox did not return a node reference for "${selector}" (got empty)`);
  }
  const node = remote as { type?: unknown; sharedId?: unknown };
  if (node.type === "null" || node.type === "undefined") return undefined;
  if (node.type === "node") {
    if (typeof node.sharedId !== "string" || node.sharedId.length === 0) {
      throw new Error(`Firefox did not return a shared node id for "${selector}"`);
    }
    return node.sharedId;
  }
  const got = typeof node.type === "string" ? node.type : "empty";
  throw new Error(`Firefox did not return a node reference for "${selector}" (got ${got})`);
}

export interface TargetSpec {
  kind: "ref" | "css";
  selector: string;
  role?: string;
  name?: string;
  nth?: number;
  scopeSelector?: string;
  interactive?: boolean;
  compact?: boolean;
  maxDepth?: number;
}

export function resolveTargetSpec(selector: string, refMap?: RefMap, currentContext?: string): TargetSpec {
  const ref = parseRef(selector);
  if (ref) {
    const entry = refMap?.[ref];
    if (!entry) {
      throw new Error(`Ref '${selector}' not found. Run browser_snapshot first to get current refs.`);
    }
    if (entry.context && currentContext && entry.context !== currentContext) {
      throw new Error(`Ref '${selector}' was captured on a different tab. Run browser_snapshot on the current tab first.`);
    }
    return {
      kind: "ref",
      selector,
      role: entry.role,
      name: entry.name,
      nth: entry.nth,
      scopeSelector: entry.scopeSelector,
      interactive: entry.interactive,
      compact: entry.compact,
      maxDepth: entry.maxDepth,
    };
  }
  return { kind: "css", selector };
}

interface PendingCommand {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

async function openBidiSocket(wsUrl: string, timeoutMs = 5_000, signal?: AbortSignal, waitForClose = false): Promise<WebSocket> {
  if (signal?.aborted) throw new Error("Firefox BiDi attach cancelled");
  // Attach-only callers have already validated the exact literal URL, including port 80
  // (URL.port normalizes that default port away in the legacy local validator).
  const validated = waitForClose ? wsUrl : validateLoopbackWsUrl(wsUrl);
  const ws = new WebSocket(validated);
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      cleanup();
      if (waitForClose) {
        void closeAttachedSocket(ws).then(() => reject(error), () => reject(
          new Error(`${error.message}; Firefox BiDi socket closure could not be confirmed`, { cause: error }),
        ));
      } else {
        try { ws.close(); } catch { /* socket may still be connecting */ }
        reject(error);
      }
    };
    const timer = setTimeout(() => fail(new Error(`Timed out connecting to ${validated}`)), timeoutMs);
    const onOpen = () => { cleanup(); resolve(); };
    const onError = () => fail(new Error(`Could not connect to ${validated}`));
    const onAbort = () => fail(new Error("Firefox BiDi attach cancelled"));
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onError, { once: true });
    ws.addEventListener("close", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  return ws;
}

/** Wait for remote socket shutdown before its forward can be released. */
async function closeAttachedSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === 3) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => { clearTimeout(timer); ws.removeEventListener("close", finish); resolve(); };
    const timer = setTimeout(() => {
      ws.removeEventListener("close", finish);
      reject(new Error("Firefox BiDi socket closure could not be confirmed"));
    }, 1_000);
    ws.addEventListener("close", finish, { once: true });
    try { ws.close(); } catch (err) {
      clearTimeout(timer);
      ws.removeEventListener("close", finish);
      reject(err);
    }
  });
}

function buildMissingPortError(sessionName: string, firefoxRunning: boolean, firefoxApp: string): Error {
  const nameArg = sessionName || "<name>";
  if (firefoxRunning) {
    return new Error(
      `Firefox is running without WebDriver BiDi enabled on 127.0.0.1. ` +
        `To quit cleanly and restart Firefox with session restore and BiDi enabled, re-run with --relaunch:\n` +
        `  bp session create ${nameArg} --browser real-firefox --relaunch\n` +
        `Or restart Firefox yourself in the background with:\n` +
        `  open -g -a ${JSON.stringify(firefoxApp)} --args --remote-debugging-port ${DEFAULT_BIDI_PORT}`,
    );
  }
  return new Error(
    `Firefox is not running with --remote-debugging-port on 127.0.0.1. ` +
      `Start Firefox in the background with:\n` +
      `  open -g -a ${JSON.stringify(firefoxApp)} --args --remote-debugging-port ${DEFAULT_BIDI_PORT}\n` +
      `Or pass --relaunch to start it automatically:\n` +
      `  bp session create ${nameArg} --browser real-firefox --relaunch`,
  );
}

/**
 * Connect to a user's real Firefox over WebDriver BiDi (127.0.0.1 only).
 * Opens a dedicated background tab for bp, tracks tabs bp creates so user tabs
 * are never modified or closed, and never touches cookies/storage/credentials.
 */
export async function connectRealFirefox(
  options: RealFirefoxLaunchOptions = {},
  buffers?: {
    consoleMessages: ConsoleMessage[];
    networkRequests: NetworkRequest[];
  },
  deps: RealFirefoxDeps = {},
): Promise<RealFirefoxSession> {
  const firefoxApp = options.firefoxApp ?? DEFAULT_FIREFOX_APP_MAC;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const profilesRoot = deps.firefoxProfilesRoot ?? defaultFirefoxProfilesRoot();
  const findRunningPids = deps.findRunningFirefoxPids ?? defaultFindRunningFirefoxPids;
  const findProfileOwnerPids =
    deps.findProfileOwnerPids ??
    ((profileDir: string, candidatePids?: number[]) =>
      defaultFindProfileOwnerPids(profileDir, candidatePids, { lsofBin: deps.lsofBin }));
  const requestGracefulQuit = deps.requestGracefulQuit ?? defaultRequestGracefulQuit;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const startFirefoxBg = deps.startFirefoxBackground ?? defaultStartFirefoxBackground;

  /** Quit a Firefox bp started with the remote port and, if it was running before, start it normally. */
  async function undoRelaunch(entry: { profileDir?: string; wasRunning: boolean }, pid: number): Promise<void> {
    if (pid > 0 && isPidAlive(pid)) {
      await requestGracefulQuit(pid);
      const deadline = Date.now() + startupTimeoutMs;
      while (Date.now() < deadline && isPidAlive(pid)) await sleep(150);
      if (isPidAlive(pid)) {
        throw new RealFirefoxRestoreError(
          `Firefox (pid ${pid}) is still running with --remote-debugging-port (robot mode) because it did not quit ` +
            `(an unsaved-work prompt?). Quit Firefox (Cmd+Q) and reopen it normally.`,
        );
      }
      protectedRealFirefoxPids.delete(pid);
    }
    if (!entry.wasRunning) return;
    if (entry.profileDir) {
      await armOneShotSessionRestore(entry.profileDir);
      await clearStaleBidiServerFiles(entry.profileDir);
    }
    await startFirefoxBg(firefoxApp, null, entry.profileDir);
  }

  /** A relaunch whose BiDi endpoint never came up must not leave Firefox in remote mode either. */
  /** The pid of the Firefox bp relaunched, found by profile lock (or the sole running Firefox); 0 if it is gone. */
  async function relaunchedOwnerPid(entry: { profileDir?: string }): Promise<number> {
    const pids = entry.profileDir ? await findProfileOwnerPids(entry.profileDir) : await findRunningPids(firefoxApp);
    if (pids.length > 1) {
      throw new RealFirefoxRestoreError(
        `Cannot tell which Firefox (pids ${pids.join(", ")}) bp relaunched with --remote-debugging-port; quit Firefox (Cmd+Q) and reopen it normally.`,
      );
    }
    return pids[0] ?? 0;
  }

  async function undoFailedRelaunch(entry: { profileDir?: string; wasRunning: boolean }, startError: string): Promise<never> {
    try {
      // With no owner left (the remote-mode start crashed) undoRelaunch still restarts a Firefox that was running.
      await undoRelaunch(entry, await relaunchedOwnerPid(entry));
    } catch (e) {
      throw new RealFirefoxRestoreError(`${startError} ${e instanceof Error ? e.message : String(e)}`);
    }
    throw new Error(`${startError} bp quit that Firefox again${entry.wasRunning ? " and restarted it normally" : ""}.`);
  }

  const tryCandidates = async (
    overrideProfileDir?: string,
  ): Promise<{ ws: WebSocket; wsUrl: string } | null> => {
    const effectiveOptions = overrideProfileDir ? { ...options, profileDir: overrideProfileDir } : options;
    const urls = await discoverBidiWsUrls(effectiveOptions, profilesRoot);
    for (const candidate of urls) {
      try {
        const ws = await openBidiSocket(candidate, 2_500);
        return { ws, wsUrl: candidate };
      } catch {
        // Try next candidate
      }
    }
    return null;
  };

  let connected = await tryCandidates();
  // Set only when this call quit/started Firefox with the remote port, so close() can undo it.
  let relaunched: { profileDir?: string; wasRunning: boolean } | null = null;

  if (!connected) {
    let allFirefoxPids: number[];
    try {
      allFirefoxPids = await findRunningPids(firefoxApp);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Refusing ${options.relaunch ? "--relaunch" : "Firefox inspection"}: failed to inspect running Firefox processes (${detail}).`,
      );
    }
    for (const pid of allFirefoxPids) protectedRealFirefoxPids.add(pid);

    if (options.profileDir) {
      const resolvedProfileDir = path.resolve(options.profileDir);
      let profileOwnerPids: number[];
      try {
        profileOwnerPids = await findProfileOwnerPids(resolvedProfileDir, allFirefoxPids);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Refusing ${options.relaunch ? "--relaunch " : ""}for profile '${resolvedProfileDir}': failed to verify profile lock owner (${detail}).`,
        );
      }
      for (const pid of profileOwnerPids) protectedRealFirefoxPids.add(pid);

      if (!options.relaunch) {
        throw buildMissingPortError(options.sessionName ?? "firefox", profileOwnerPids.length > 0, firefoxApp);
      }
      if (profileOwnerPids.length > 1) {
        throw new Error(
          `Refusing --relaunch for profile '${resolvedProfileDir}': multiple processes (${profileOwnerPids.join(", ")}) hold its lock.`,
        );
      }

      // Fail closed: if any Firefox instance is running while the target profile reported no lock
      // owner, prove every running Firefox PID owns a distinct known profile before touching prefs.js
      // or launching. If any running Firefox PID has an unknown owner, refuse immediately.
      if (profileOwnerPids.length === 0 && allFirefoxPids.length > 0) {
        const targetRealDir = await fs.realpath(resolvedProfileDir).catch(() => resolvedProfileDir);
        let knownProfiles: string[];
        try {
          knownProfiles = await listKnownProfileDirs(profilesRoot);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Refusing --relaunch for profile '${resolvedProfileDir}': failed to inspect known Firefox profiles (${detail}).`,
          );
        }
        const unaccountedPids = new Set<number>(allFirefoxPids);

        for (const candidateDir of knownProfiles) {
          if (unaccountedPids.size === 0) break;
          const candidateRealDir = await fs.realpath(candidateDir).catch(() => path.resolve(candidateDir));
          if (candidateRealDir === targetRealDir) continue;

          let otherOwners: number[];
          try {
            otherOwners = await findProfileOwnerPids(candidateDir, Array.from(unaccountedPids));
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
              `Refusing --relaunch for profile '${resolvedProfileDir}': failed to verify running Firefox profile owners (${detail}).`,
            );
          }
          for (const pid of otherOwners) {
            protectedRealFirefoxPids.add(pid);
            unaccountedPids.delete(pid);
          }
        }

        if (unaccountedPids.size > 0) {
          throw new Error(
            `Refusing --relaunch for profile '${resolvedProfileDir}': Firefox is running (pids: ${Array.from(unaccountedPids).join(", ")}) ` +
              `with an unknown profile owner, so Browserplex cannot prove '${resolvedProfileDir}' is not already in use.`,
          );
        }
      }

      // Before treating the target profile as unused, also inspect its lock without the configured
      // Firefox binary PID filter so a live profile held by another binary (e.g. Firefox Nightly or
      // Developer Edition when --firefox-app is the default) is never modified or relaunched over.
      if (profileOwnerPids.length === 0) {
        let unfilteredOwners: number[];
        try {
          unfilteredOwners = await findProfileOwnerPids(resolvedProfileDir);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(
            `Refusing --relaunch for profile '${resolvedProfileDir}': failed to verify profile lock owner (${detail}).`,
          );
        }
        if (unfilteredOwners.length > 0) {
          for (const pid of unfilteredOwners) protectedRealFirefoxPids.add(pid);
          throw new Error(
            `Refusing --relaunch for profile '${resolvedProfileDir}': profile lock is held by running process(es) (${unfilteredOwners.join(", ")}) ` +
              `not matching '${firefoxApp}'. Pass --firefox-app <path> to match that Firefox binary or close it first.`,
          );
        }
      }

      if (profileOwnerPids.length === 1) {
        const targetPid = profileOwnerPids[0];
        await requestGracefulQuit(targetPid);
        const quitDeadline = Date.now() + startupTimeoutMs;
        while (Date.now() < quitDeadline && isPidAlive(targetPid)) {
          await sleep(150);
        }
        if (isPidAlive(targetPid)) {
          throw new Error(
            `Timed out waiting for Firefox (pid ${targetPid}) to quit cleanly during --relaunch. ` +
              `Close any unsaved-work prompt in Firefox and retry.`,
          );
        }
        protectedRealFirefoxPids.delete(targetPid);
      }

      await armOneShotSessionRestore(resolvedProfileDir);
      await clearStaleBidiServerFiles(resolvedProfileDir);
      // Default to ephemeral port 0 when discovering through WebDriverBiDiServer.json in the profile,
      // avoiding collisions if an unrelated Firefox/Chrome already owns port 9222.
      const targetPort = options.port ?? 0;
      await startFirefoxBg(firefoxApp, targetPort, resolvedProfileDir);
      relaunched = { profileDir: resolvedProfileDir, wasRunning: profileOwnerPids.length === 1 };

      const startDeadline = Date.now() + startupTimeoutMs;
      while (Date.now() < startDeadline && !connected) {
        await sleep(200);
        connected = await tryCandidates(resolvedProfileDir);
      }
      if (!connected) {
        throw await undoFailedRelaunch(
          relaunched!,
          `Relaunched Firefox profile '${resolvedProfileDir}' with --remote-debugging-port ${targetPort}, ` +
            `but WebDriver BiDi did not become reachable on 127.0.0.1 within ${startupTimeoutMs}ms.`,
        );
      }
    } else {
      if (!options.relaunch) {
        throw buildMissingPortError(options.sessionName ?? "firefox", allFirefoxPids.length > 0, firefoxApp);
      }

      if (!deps.findProfileOwnerPids) {
        try {
          await resolveLsofBinary({ lsofBin: deps.lsofBin });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`Refusing --relaunch: failed to verify Firefox profile lock owner (${detail}).`);
        }
      }

      let knownProfiles: string[];
      try {
        knownProfiles = await listKnownProfileDirs(profilesRoot);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Refusing --relaunch: failed to inspect Firefox profiles in '${profilesRoot}' (${detail}).`);
      }
      let restoreProfileDir: string | undefined;

      if (allFirefoxPids.length > 0) {
        if (allFirefoxPids.length > 1) {
          throw new Error(
            `Refusing --relaunch because multiple Firefox instances are running (pids: ${allFirefoxPids.join(", ")}). ` +
              `Pass --firefox-profile <dir> to select which profile to relaunch without closing unrelated profiles.`,
          );
        }

        const solePid = allFirefoxPids[0];
        const matchingProfiles: string[] = [];
        for (const dir of knownProfiles) {
          let owners: number[];
          try {
            owners = await findProfileOwnerPids(dir, allFirefoxPids);
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
              `Refusing --relaunch: failed to verify profile lock owner for '${dir}' (${detail}).`,
            );
          }
          if (owners.includes(solePid)) {
            matchingProfiles.push(dir);
          }
        }
        if (matchingProfiles.length !== 1) {
          throw new Error(
            `Refusing --relaunch because running Firefox (pid ${solePid}) could not be uniquely matched to a profile in '${profilesRoot}' ` +
              `(matched ${matchingProfiles.length}; profile owner is ${matchingProfiles.length === 0 ? "unknown" : "ambiguous"}). ` +
              `Pass --firefox-profile <dir> to target that profile explicitly.`,
          );
        }
        restoreProfileDir = matchingProfiles[0];

        await requestGracefulQuit(solePid);
        const quitDeadline = Date.now() + startupTimeoutMs;
        while (Date.now() < quitDeadline && isPidAlive(solePid)) {
          await sleep(150);
        }
        if (isPidAlive(solePid)) {
          throw new Error(
            `Timed out waiting for Firefox (pid ${solePid}) to quit cleanly during --relaunch. ` +
              `Close any unsaved-work prompt in Firefox and retry.`,
          );
        }
        protectedRealFirefoxPids.delete(solePid);
      } else {
        if (knownProfiles.length === 1) {
          restoreProfileDir = knownProfiles[0];
        } else if (knownProfiles.length > 1) {
          const iniRaw = await fs.readFile(path.join(profilesRoot, "profiles.ini"), "utf8").catch((err) => {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "";
            throw err;
          });
          if (iniRaw) {
            restoreProfileDir = resolveDefaultProfileFromIni(iniRaw, profilesRoot);
          }
        }

        const dirsToVerify = restoreProfileDir ? [restoreProfileDir] : knownProfiles;
        for (const dir of dirsToVerify) {
          let existingOwners: number[];
          try {
            // Pass no candidatePids filter so locks held by non-matching Firefox binaries
            // (e.g. Firefox Nightly / Developer Edition) are detected via unfiltered lsof / lock symlink.
            existingOwners = await findProfileOwnerPids(dir);
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
              `Refusing --relaunch: failed to verify profile lock owner for '${dir}' (${detail}).`,
            );
          }
          if (existingOwners.length > 0) {
            for (const pid of existingOwners) protectedRealFirefoxPids.add(pid);
            throw new Error(
              `Refusing --relaunch: profile '${dir}' is locked by running process(es) (${existingOwners.join(", ")}) ` +
                `not matching '${firefoxApp}'. Pass --firefox-app <path> to match that Firefox binary or close it first.`,
            );
          }
        }
      }

      if (restoreProfileDir) {
        await armOneShotSessionRestore(restoreProfileDir);
        await clearStaleBidiServerFiles(restoreProfileDir);
      }

      const targetPort = options.port ?? (restoreProfileDir ? 0 : DEFAULT_BIDI_PORT);
      await startFirefoxBg(firefoxApp, targetPort, restoreProfileDir);
      relaunched = { profileDir: restoreProfileDir, wasRunning: allFirefoxPids.length > 0 };

      const startDeadline = Date.now() + startupTimeoutMs;
      while (Date.now() < startDeadline && !connected) {
        await sleep(200);
        connected = await tryCandidates(restoreProfileDir);
      }
      if (!connected) {
        throw await undoFailedRelaunch(
          relaunched!,
          `Relaunched Firefox${restoreProfileDir ? ` profile '${restoreProfileDir}'` : ""} with --remote-debugging-port ${targetPort}, ` +
            `but WebDriver BiDi did not become reachable on 127.0.0.1 within ${startupTimeoutMs}ms.`,
        );
      }
    }
  }

  const { ws, wsUrl } = connected;
  let firefoxPid = 0;
  if (relaunched) relaunchedEndpoints.set(wsUrl, { ...relaunched, users: 0 });
  const relaunchEntry = relaunchedEndpoints.get(wsUrl);
  if (relaunchEntry) relaunchEntry.users++;
  let released = false;
  /**
   * browserplex-7i1: never leave the user's Firefox in remote (robot) mode. When the last bp session on a
   * Firefox that bp itself relaunched with --remote-debugging-port closes, quit it gracefully and, if it
   * was running before, start it again normally (no port) with its session restored. Throws when that
   * fails, so `session destroy` tells the user to quit Firefox themselves.
   */
  async function releaseRelaunch(): Promise<void> {
    if (released || !relaunchEntry) return;
    released = true;
    if (--relaunchEntry.users > 0) return;
    relaunchedEndpoints.delete(wsUrl);
    try {
      // A failed session.new leaves firefoxPid unknown: find the relaunched Firefox by its profile lock.
      await undoRelaunch(relaunchEntry, firefoxPid || (await relaunchedOwnerPid(relaunchEntry)));
    } catch (e) {
      if (e instanceof RealFirefoxRestoreError) throw e;
      throw new RealFirefoxRestoreError(
        `bp could not restart Firefox without --remote-debugging-port (${e instanceof Error ? e.message : String(e)}). ` +
          `Quit Firefox (Cmd+Q) and reopen it normally.`,
      );
    }
  }
  return createBidiSession(ws, wsUrl, buffers, {
    startupTimeoutMs,
    releaseRelaunch,
    onPid(pid) { protectedRealFirefoxPids.add(pid); firefoxPid = pid; },
  });
}

export interface AttachedFirefoxOptions {
  /** Exact literal loopback /session endpoint; no discovery or local lifecycle ownership. */
  wsUrl: string;
  startupTimeoutMs?: number;
  /** Cancels startup; already dispatched creates drain within the startup budget. */
  signal?: AbortSignal;
}

type FirefoxBuffers = { consoleMessages: ConsoleMessage[]; networkRequests: NetworkRequest[] };

/** Attach-only reuse seam for an explicitly forwarded BiDi endpoint. Never inspects local Firefox. */
export async function connectAttachedFirefox(
  options: AttachedFirefoxOptions,
  buffers?: FirefoxBuffers,
): Promise<RealFirefoxSession> {
  const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error("startupTimeoutMs must be an integer from 1 to 120000");
  }
  // Compare the literal URL as well as parsing it: no userinfo, alternate paths or fallback endpoints.
  const match = /^ws:\/\/127\.0\.0\.1:([0-9]+)\/session$/.exec(options.wsUrl);
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) {
    throw new Error("Firefox attach requires ws://127.0.0.1:<port>/session");
  }
  const deadline = Date.now() + timeoutMs;
  const ws = await openBidiSocket(options.wsUrl, timeoutMs, options.signal, true);
  return createBidiSession(ws, options.wsUrl, buffers, {
    startupTimeoutMs: timeoutMs,
    deadline,
    signal: options.signal,
    strict: true,
    releaseRelaunch: async () => {},
  });
}

async function createBidiSession(
  ws: WebSocket,
  wsUrl: string,
  buffers: FirefoxBuffers | undefined,
  lifecycle: {
    startupTimeoutMs: number;
    releaseRelaunch: () => Promise<void>;
    onPid?: (pid: number) => void;
    strict?: boolean;
    deadline?: number;
    signal?: AbortSignal;
  },
): Promise<RealFirefoxSession> {
  const { startupTimeoutMs, releaseRelaunch } = lifecycle;
  let nextId = 1;
  const pending = new Map<number, PendingCommand>();
  const ownedContexts = new Set<string>();
  const pendingTabCreates = new Set<Promise<void>>();
  const pendingContextCloses = new Map<string, Promise<void>>();
  let activeContext = "";
  let activeUrl = "about:blank";
  let closing = false;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let remoteOwnershipUncertain = false;

  const consoleMessages = buffers?.consoleMessages ?? [];
  const networkRequests = buffers?.networkRequests ?? [];

  const rejectAllPending = (reason: Error) => {
    for (const [id, waiter] of pending.entries()) {
      pending.delete(id);
      clearTimeout(waiter.timer);
      if (waiter.method === "session.new" || waiter.method === "browsingContext.create") remoteOwnershipUncertain = true;
      waiter.reject(reason);
    }
  };

  ws.addEventListener("close", () => {
    closed = true;
    rejectAllPending(new Error("WebDriver BiDi WebSocket connection closed"));
  });

  ws.addEventListener("error", () => {
    if (ws.readyState !== WebSocket.OPEN) {
      rejectAllPending(new Error("WebDriver BiDi WebSocket error"));
    }
  });

  ws.addEventListener("message", (ev) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)!;
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.type === "success") {
        waiter.resolve((msg.result as Record<string, unknown>) ?? {});
      } else {
        const errCode = typeof msg.error === "string" ? msg.error : "bidi_error";
        const errMsg = typeof msg.message === "string" ? msg.message : "WebDriver BiDi command failed";
        waiter.reject(new Error(`${errCode}: ${errMsg}`));
      }
      return;
    }

    if (msg.type === "event" && typeof msg.method === "string") {
      const params = (msg.params as Record<string, unknown>) ?? {};
      handleEvent(msg.method, params);
    }
  });

  function handleEvent(method: string, params: Record<string, unknown>): void {
    if (method === "browsingContext.domContentLoaded" || method === "browsingContext.fragmentNavigated" || method === "browsingContext.load") {
      if (params.context === activeContext && typeof params.url === "string") {
        activeUrl = params.url;
      }
      return;
    }
    if (method === "browsingContext.contextDestroyed") {
      const ctx = typeof params.context === "string" ? params.context : "";
      if (ctx) {
        ownedContexts.delete(ctx);
        if (activeContext === ctx) {
          const fallback = ownedContexts.values().next().value;
          if (fallback) activeContext = fallback;
        }
      }
      return;
    }
    if (method === "log.entryAdded") {
      const source = (params.source as { context?: string } | undefined)?.context;
      // Record ONLY logs from tabs bp owns (never leak logs from the user's other open tabs).
      if (!source || !ownedContexts.has(source)) return;
      const level = typeof params.method === "string" ? params.method : typeof params.level === "string" ? params.level : "log";
      const text = typeof params.text === "string" ? params.text : "";
      consoleMessages.push({
        type: level,
        text,
        timestamp: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
      });
      if (consoleMessages.length > 1000) consoleMessages.shift();
      return;
    }
    if (method === "network.beforeRequestSent") {
      const ctx = typeof params.context === "string" ? params.context : "";
      if (!ctx || !ownedContexts.has(ctx)) return;
      const req = params.request as { url?: string; method?: string } | undefined;
      if (req?.url) {
        networkRequests.push({
          url: req.url,
          method: req.method ?? "GET",
          timestamp: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
        });
        if (networkRequests.length > 1000) networkRequests.shift();
      }
      return;
    }
    if (method === "network.responseCompleted") {
      const ctx = typeof params.context === "string" ? params.context : "";
      if (!ctx || !ownedContexts.has(ctx)) return;
      const req = params.request as { url?: string } | undefined;
      const res = params.response as { status?: number } | undefined;
      if (req?.url && typeof res?.status === "number") {
        const match = networkRequests.find((r) => r.url === req.url && r.status === undefined);
        if (match) match.status = res.status;
      }
    }
  }

  function sendInternal(method: string, params: Record<string, unknown> = {}, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WebDriver BiDi session is closed"));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        if (method === "session.new" || method === "browsingContext.create") remoteOwnershipUncertain = true;
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for BiDi ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  function send(method: string, params: Record<string, unknown> = {}, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (closing || closed) {
      return Promise.reject(new Error("WebDriver BiDi session is closing"));
    }
    return sendInternal(method, params, timeoutMs);
  }

  /**
   * Create a background tab and register it in `ownedContexts` inside a tracked promise so
   * concurrent `close()` calls always wait for any in-flight `browsingContext.create` reply
   * and close every tab bp opened before sending `session.end`.
   */
  async function createOwnedBackgroundTab(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<string> {
    if (closing || closed) {
      throw new Error("WebDriver BiDi session is closing");
    }
    let createdCtx = "";
    const op = (async () => {
      const created = await sendInternal("browsingContext.create", { type: "tab", background: true }, timeoutMs);
      const ctx = typeof created.context === "string" ? created.context : "";
      if (lifecycle.strict && !ctx.trim()) {
        remoteOwnershipUncertain = true;
        throw new Error("Firefox browsingContext.create did not return a valid context id");
      }
      if (ctx) {
        ownedContexts.add(ctx);
        createdCtx = ctx;
      }
    })();
    pendingTabCreates.add(op);
    try {
      await op;
    } finally {
      pendingTabCreates.delete(op);
    }
    if (!createdCtx) {
      throw new Error("Firefox browsingContext.create did not return a context id");
    }
    if (closing || closed) {
      throw new Error("WebDriver BiDi session closed while creating tab");
    }
    return createdCtx;
  }

  async function closeOwnedContext(context: string, timeoutMs: number): Promise<void> {
    const pendingClose = pendingContextCloses.get(context);
    if (pendingClose) return pendingClose;
    const op = sendInternal("browsingContext.close", { context }, timeoutMs).then(() => {
      ownedContexts.delete(context);
    });
    pendingContextCloses.set(context, op);
    try { await op; } finally { pendingContextCloses.delete(context); }
  }

  async function subscribeOwnedContext(context: string, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<void> {
    try {
      await send("session.subscribe", {
        events: [
          "log.entryAdded",
          "network.beforeRequestSent",
          "network.responseCompleted",
          "browsingContext.domContentLoaded",
          "browsingContext.fragmentNavigated",
          "browsingContext.contextDestroyed",
        ],
        contexts: [context],
      }, timeoutMs);
    } catch (err) {
      // Preserve the existing local compatibility behavior; forwarded attachment requires subscriptions.
      if (lifecycle.strict) throw err;
    }
  }

  const handshakeTimeoutMs = Math.max(DEFAULT_COMMAND_TIMEOUT_MS, startupTimeoutMs);
  const startupBudget = () => {
    if (lifecycle.signal?.aborted) throw new Error("Firefox BiDi attach cancelled");
    if (lifecycle.deadline !== undefined) {
      const remaining = lifecycle.deadline - Date.now();
      if (remaining <= 0) throw new Error("Firefox BiDi attach startup timed out");
      return remaining;
    }
    return handshakeTimeoutMs;
  };
  let sessionId = "";
  let sessionCreated = false;
  try {
    const newSession = await sendInternal("session.new", { capabilities: {} }, startupBudget());
    sessionCreated = true;
    sessionId = typeof newSession.sessionId === "string" ? newSession.sessionId : "";
    if (lifecycle.strict && !sessionId.trim()) {
      throw new Error("Firefox session.new did not return a valid session id");
    }
    const caps = newSession.capabilities as Record<string, unknown> | undefined;
    const mozPid = Number(caps?.["moz:processID"]);
    if (Number.isInteger(mozPid) && mozPid > 0) lifecycle.onPid?.(mozPid);

    const ctx = await createOwnedBackgroundTab(startupBudget());
    activeContext = ctx;
    await subscribeOwnedContext(ctx, lifecycle.strict ? startupBudget() : DEFAULT_COMMAND_TIMEOUT_MS);
    if (lifecycle.strict) startupBudget();
  } catch (err) {
    const cleanupErrors: unknown[] = [];
    for (const ctx of ownedContexts) {
      await closeOwnedContext(ctx, 2_000).catch((e) => cleanupErrors.push(e));
    }
    if (sessionId || (lifecycle.strict && sessionCreated)) {
      await sendInternal("session.end", {}, 2_000).catch((e) => cleanupErrors.push(e));
    }
    try {
      if (lifecycle.strict) await closeAttachedSocket(ws);
      else ws.close();
    } catch (e) { cleanupErrors.push(e); }
    const restoreErr = await releaseRelaunch().then(() => null, (e: unknown) => e);
    if (restoreErr) {
      throw new RealFirefoxRestoreError(
        `${err instanceof Error ? err.message : String(err)}; ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
      );
    }
    if (lifecycle.strict && (cleanupErrors.length || remoteOwnershipUncertain)) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}; remote Firefox cleanup could not be confirmed`, { cause: err });
    }
    throw err;
  }

  /** Run an operation in the selected context through the existing BiDi proxy. */
  async function callInPage<T>(
    targetCtx: string,
    functionDeclaration: string,
    args: unknown[] = [],
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<T> {
    const bidiArgs = args.map((arg) => toBidiLocalValue(arg));
    const res = await send(
      "script.callFunction",
      {
        functionDeclaration,
        arguments: bidiArgs,
        target: { context: targetCtx },
        awaitPromise: true,
        resultOwnership: "none",
      },
      timeoutMs,
    );
    if (res.type === "exception") {
      const details = res.exceptionDetails as { text?: string } | undefined;
      throw new Error(details?.text ?? "In-page script threw an exception");
    }
    return deserializeBidiValue(res.result) as T;
  }

  async function locateVisiblePoint(
    targetCtx: string,
    selector: string,
    refMap: RefMap,
    timeoutMs: number,
  ): Promise<{ x: number; y: number; valueLength: number; tagName: string }> {
    const spec = resolveTargetSpec(selector, refMap, targetCtx);
    const deadline = Date.now() + timeoutMs;
    let lastReason = "not found";

    while (Date.now() <= deadline) {
      const probe = await callInPage<{
        status: string;
        x?: number;
        y?: number;
        valueLength?: number;
        tagName?: string;
      }>(
        targetCtx,
        `(spec) => {
          ${IN_PAGE_ARIA_HELPERS}
          const found = findByRefOrSelector(spec);
          if (!found.element) {
            return { status: "missing" };
          }
          const el = found.element;
          const r0 = el.getBoundingClientRect();
          const inViewport =
            r0.width > 0 &&
            r0.height > 0 &&
            r0.top >= 0 &&
            r0.left >= 0 &&
            r0.bottom <= (window.innerHeight || document.documentElement.clientHeight) &&
            r0.right <= (window.innerWidth || document.documentElement.clientWidth);
          if (!inViewport) {
            el.scrollIntoView({ block: "center", inline: "center" });
          }
          if (!isVisible(el)) {
            return { status: "hidden" };
          }
          const r = el.getBoundingClientRect();
          const x = Math.max(0, Math.round(r.left + r.width / 2));
          const y = Math.max(0, Math.round(r.top + r.height / 2));
          const val = (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) ? Array.from(String(el.value || "")).length : 0;
          return { status: "ok", x, y, valueLength: val, tagName: el.tagName.toLowerCase() };
        }`,
        [spec],
        Math.max(5_000, timeoutMs),
      );

      if (probe.status === "ok" && typeof probe.x === "number" && typeof probe.y === "number") {
        return {
          x: probe.x,
          y: probe.y,
          valueLength: probe.valueLength ?? 0,
          tagName: probe.tagName ?? "",
        };
      }
      lastReason = probe.status === "hidden" ? "element is not visible" : "element not found";
      if (Date.now() + 100 > deadline) break;
      await sleep(100);
    }

    if (lastReason === "element is not visible") {
      throw new Error(`Element "${selector}" is not visible. Try scrolling it into view or check if it's hidden.`);
    }
    throw new Error(
      `Timeout waiting for "${selector}". The element may not exist or may be slow to appear. Try increasing timeout or check the selector.`,
    );
  }

  async function refreshContextUrl(targetCtx: string): Promise<string> {
    try {
      const tree = await send("browsingContext.getTree", { root: targetCtx, maxDepth: 0 }, 5_000);
      const contexts = tree.contexts as Array<{ url?: string }> | undefined;
      const resolvedUrl = contexts?.[0]?.url;
      if (resolvedUrl && activeContext === targetCtx) {
        activeUrl = resolvedUrl;
      }
      return resolvedUrl ?? activeUrl;
    } catch {
      return activeUrl;
    }
  }

  async function typeInContext(
    ctx: string,
    selector: string,
    text: string,
    submit: boolean,
    refMap: RefMap,
    timeoutMs = 5_000,
  ): Promise<void> {
    const { x, y, valueLength } = await locateVisiblePoint(ctx, selector, refMap, timeoutMs);

    // Focus target via real BiDi pointer click
    await send(
      "input.performActions",
      {
        context: ctx,
        actions: [
          {
            type: "pointer",
            id: "mouse-0",
            parameters: { pointerType: "mouse" },
            actions: [
              { type: "pointerMove", x, y, duration: 0 },
              { type: "pointerDown", button: 0 },
              { type: "pointerUp", button: 0 },
            ],
          },
        ],
      },
      Math.max(DEFAULT_COMMAND_TIMEOUT_MS, timeoutMs),
    );

    // Clear any pre-existing characters purely via BiDi input.performActions (ArrowRight + Backspace)
    const keyActions: Array<{ type: "keyDown" | "keyUp"; value: string }> = [];
    if (valueLength > 0) {
      for (let i = 0; i < valueLength; i++) {
        keyActions.push({ type: "keyDown", value: "\uE014" }, { type: "keyUp", value: "\uE014" });
      }
      for (let i = 0; i < valueLength; i++) {
        keyActions.push({ type: "keyDown", value: "\uE003" }, { type: "keyUp", value: "\uE003" });
      }
    }
    for (const ch of Array.from(text)) {
      const keyVal = ch === "\n" ? "\uE007" : ch;
      keyActions.push({ type: "keyDown", value: keyVal }, { type: "keyUp", value: keyVal });
    }
    if (submit) {
      keyActions.push({ type: "keyDown", value: "\uE007" }, { type: "keyUp", value: "\uE007" });
    }

    if (keyActions.length > 0) {
      await send(
        "input.performActions",
        {
          context: ctx,
          actions: [{ type: "key", id: "keyboard-0", actions: keyActions }],
        },
        Math.max(DEFAULT_COMMAND_TIMEOUT_MS, timeoutMs),
      );
    }
    await send("input.releaseActions", { context: ctx }).catch(() => {});
    await refreshContextUrl(ctx);
  }

  return {
    kind: "real-firefox",
    wsUrl,
    sessionId,
    currentUrl: () => activeUrl,
    currentContext: () => activeContext,
    ownedContexts: () => ownedContexts,
    send,

    async navigate(url: string): Promise<{ url: string }> {
      const ctx = activeContext;
      const res = await send("browsingContext.navigate", {
        context: ctx,
        url,
        wait: "interactive",
      });
      const finalUrl = typeof res.url === "string" ? res.url : url;
      if (activeContext === ctx) activeUrl = finalUrl;
      return { url: finalUrl };
    },

    async navigateBack(): Promise<{ url: string }> {
      const ctx = activeContext;
      await send("browsingContext.traverseHistory", {
        context: ctx,
        delta: -1,
      });
      const url = await refreshContextUrl(ctx);
      return { url };
    },

    async getText(selector?: string, refMap?: RefMap, timeoutMs = 5_000): Promise<{ title: string; url: string; text: string }> {
      const ctx = activeContext;
      if (selector) {
        const spec = resolveTargetSpec(selector, refMap, ctx);
        const deadline = Date.now() + timeoutMs;
        while (Date.now() <= deadline) {
          const found = await callInPage<{ ok: boolean; title: string; url: string; text: string }>(
            ctx,
            IN_PAGE_ELEMENT_TEXT_FN,
            [spec],
          );
          if (found.ok) {
            if (activeContext === ctx && found.url) activeUrl = found.url;
            return { title: found.title, url: found.url, text: found.text };
          }
          if (Date.now() + 100 > deadline) break;
          await sleep(100);
        }
        throw new Error(`Timeout waiting for "${selector}". The element may not exist or may be slow to appear.`);
      }

      const pageInfo = await callInPage<{ title: string; url: string; text: string }>(
        ctx,
        IN_PAGE_PAGE_TEXT_FN,
      );
      if (activeContext === ctx && pageInfo.url) activeUrl = pageInfo.url;
      return pageInfo;
    },

    async snapshot(snapshotOpts = {}): Promise<RealFirefoxSnapshotResult> {
      const ctx = activeContext;
      const scopeSelector = snapshotOpts.selector && snapshotOpts.selector.trim() ? snapshotOpts.selector.trim() : null;
      const res = await callInPage<{
        title: string;
        url: string;
        tree: string;
        refs: RefMap;
      }>(
        ctx,
        IN_PAGE_SNAPSHOT_FN,
        [
          {
            interactive: snapshotOpts.interactive ?? false,
            compact: snapshotOpts.compact ?? false,
            maxDepth: snapshotOpts.maxDepth ?? null,
            selector: scopeSelector,
          },
        ],
      );
      for (const entry of Object.values(res.refs)) {
        entry.context = ctx;
      }
      if (activeContext === ctx && res.url) activeUrl = res.url;
      return res;
    },

    async evaluate(script: string): Promise<unknown> {
      const ctx = activeContext;
      const res = await send("script.evaluate", {
        expression: script,
        target: { context: ctx },
        awaitPromise: true,
        resultOwnership: "none",
      });
      if (res.type === "exception") {
        const details = res.exceptionDetails as { text?: string } | undefined;
        throw new Error(details?.text ?? "Evaluation failed");
      }
      return deserializeBidiValue(res.result);
    },

    async click(selector: string, refMap: RefMap, timeoutMs = 5_000): Promise<void> {
      const ctx = activeContext;
      const { x, y } = await locateVisiblePoint(ctx, selector, refMap, timeoutMs);
      await send(
        "input.performActions",
        {
          context: ctx,
          actions: [
            {
              type: "pointer",
              id: "mouse-0",
              parameters: { pointerType: "mouse" },
              actions: [
                { type: "pointerMove", x, y, duration: 0 },
                { type: "pointerDown", button: 0 },
                { type: "pointerUp", button: 0 },
              ],
            },
          ],
        },
        Math.max(DEFAULT_COMMAND_TIMEOUT_MS, timeoutMs),
      );
      await send("input.releaseActions", { context: ctx }).catch(() => {});
      await refreshContextUrl(ctx);
    },

    async type(selector: string, text: string, submit: boolean, refMap: RefMap, timeoutMs = 5_000): Promise<void> {
      const ctx = activeContext;
      await typeInContext(ctx, selector, text, submit, refMap, timeoutMs);
    },

    async fillForm(
      fields: Array<{ selector: string; value: string }>,
      refMap: RefMap,
      timeoutMs = 5_000,
    ): Promise<void> {
      const ctx = activeContext;
      for (const field of fields) {
        await typeInContext(ctx, field.selector, field.value, false, refMap, timeoutMs);
      }
    },

    async upload(selector: string, files: string[], refMap: RefMap, timeoutMs = 5_000): Promise<void> {
      // Pin ctx before any await so a concurrent tab switch cannot retarget setFiles.
      const ctx = activeContext;
      const spec = resolveTargetSpec(selector, refMap, ctx);
      const deadline = Date.now() + timeoutMs;
      let sharedId: string | undefined;

      while (Date.now() <= deadline) {
        const remaining = Math.max(1, deadline - Date.now());
        const res = await send(
          "script.callFunction",
          {
            functionDeclaration: FILE_INPUT_NODE_FN,
            arguments: [toBidiLocalValue(spec)],
            target: { context: ctx },
            awaitPromise: true,
            resultOwnership: "none",
          },
          remaining,
        );
        sharedId = nodeSharedId(res, selector);
        if (sharedId) break;
        if (Date.now() + 100 > deadline) break;
        await sleep(100);
      }

      if (!sharedId) {
        throw new Error(
          `Timeout waiting for file input "${selector}". The element may not exist or may be slow to appear.`,
        );
      }

      await send(
        "input.setFiles",
        {
          context: ctx,
          element: { sharedId },
          files: files.map((file) => path.resolve(file)),
        },
        Math.max(1, timeoutMs),
      );
    },

    async pressKey(key: string): Promise<void> {
      const ctx = activeContext;
      const actions = buildKeyChordActions(key);
      await send("input.performActions", {
        context: ctx,
        actions: [{ type: "key", id: "keyboard-0", actions }],
      });
      await send("input.releaseActions", { context: ctx }).catch(() => {});
      await refreshContextUrl(ctx);
    },

    async hover(selector: string, refMap: RefMap, timeoutMs = 5_000): Promise<void> {
      const ctx = activeContext;
      const { x, y } = await locateVisiblePoint(ctx, selector, refMap, timeoutMs);
      await send(
        "input.performActions",
        {
          context: ctx,
          actions: [
            {
              type: "pointer",
              id: "mouse-0",
              parameters: { pointerType: "mouse" },
              actions: [{ type: "pointerMove", x, y, duration: 0 }],
            },
          ],
        },
        Math.max(DEFAULT_COMMAND_TIMEOUT_MS, timeoutMs),
      );
      await send("input.releaseActions", { context: ctx }).catch(() => {});
    },

    async scroll(scrollOpts: RealFirefoxScrollOptions = {}): Promise<{ deltaX: number; deltaY: number; scrollX: number; scrollY: number }> {
      const ctx = activeContext;
      const amount = scrollOpts.amount ?? 600;
      const dir = scrollOpts.direction ?? "down";
      let deltaX = scrollOpts.dx ?? 0;
      let deltaY = scrollOpts.dy ?? 0;
      if (scrollOpts.dx === undefined && scrollOpts.dy === undefined) {
        if (dir === "down") deltaY = amount;
        else if (dir === "up") deltaY = -amount;
        else if (dir === "right") deltaX = amount;
        else if (dir === "left") deltaX = -amount;
      }

      let x = 200;
      let y = 200;
      let spec: TargetSpec | null = null;
      if (scrollOpts.selector) {
        spec = resolveTargetSpec(scrollOpts.selector, scrollOpts.refMap ?? {}, ctx);
        const pt = await locateVisiblePoint(ctx, scrollOpts.selector, scrollOpts.refMap ?? {}, scrollOpts.timeoutMs ?? 5_000);
        x = pt.x;
        y = pt.y;
      } else {
        const vp = await callInPage<{ w: number; h: number }>(
          ctx,
          `() => ({
            w: Math.max(100, window.innerWidth || 800),
            h: Math.max(100, window.innerHeight || 600),
          })`,
        );
        x = Math.round(vp.w / 2);
        y = Math.round(vp.h / 2);
      }

      const before = await callInPage<{ sx: number; sy: number; docHidden: boolean }>(
        ctx,
        `(spec) => {
          ${IN_PAGE_ARIA_HELPERS}
          if (spec) {
            const { element } = findByRefOrSelector(spec);
            if (element) {
              return { sx: element.scrollLeft || 0, sy: element.scrollTop || 0, docHidden: Boolean(document.hidden) };
            }
          }
          return { sx: window.scrollX || 0, sy: window.scrollY || 0, docHidden: Boolean(document.hidden) };
        }`,
        [spec],
      );

      // Dispatch wheel input strictly through WebDriver BiDi input.performActions (never DOM scrollBy).
      await send("input.performActions", {
        context: ctx,
        actions: [
          {
            type: "wheel",
            id: "wheel-0",
            actions: [
              {
                type: "scroll",
                x,
                y,
                deltaX: Math.round(deltaX),
                deltaY: Math.round(deltaY),
                duration: 0,
                origin: "viewport",
              },
            ],
          },
        ],
      });
      await send("input.releaseActions", { context: ctx }).catch(() => {});

      const readScrollState = () =>
        callInPage<{ sx: number; sy: number; docHidden: boolean }>(
          ctx,
          `(spec) => {
            ${IN_PAGE_ARIA_HELPERS}
            if (spec) {
              const { element } = findByRefOrSelector(spec);
              if (element) {
                return {
                  sx: element.scrollLeft || window.scrollX || 0,
                  sy: element.scrollTop || window.scrollY || 0,
                  docHidden: Boolean(document.hidden),
                };
              }
            }
            return { sx: window.scrollX || 0, sy: window.scrollY || 0, docHidden: Boolean(document.hidden) };
          }`,
          [spec],
        );

      let after = await readScrollState();
      // On active visible tabs under heavy CPU load, Gecko's APZ compositor flushes wheel deltas
      // back to main-thread window.scrollY asynchronously across a few compositor frames.
      if (
        !after.docHidden &&
        after.sx === before.sx &&
        after.sy === before.sy &&
        (Math.round(deltaX) !== 0 || Math.round(deltaY) !== 0)
      ) {
        for (let attempt = 0; attempt < 15; attempt++) {
          await sleep(60);
          after = await readScrollState();
          if (after.sx !== before.sx || after.sy !== before.sy || after.docHidden) break;
        }
      }

      if (
        after.docHidden &&
        after.sx === before.sx &&
        after.sy === before.sy &&
        (deltaX !== 0 || deltaY !== 0)
      ) {
        throw new Error(
          `BiDi input.performActions wheel did not move scroll position because this Firefox tab is in the background ` +
            `(Gecko ignores compositor wheel input on inactive background tabs without activating the window; ` +
            `use 'bp eval "window.scrollBy(${Math.round(deltaX)}, ${Math.round(deltaY)})"' to scroll a background tab via JS).`,
        );
      }

      return { deltaX, deltaY, scrollX: after.sx, scrollY: after.sy };
    },

    async waitFor(waitOpts): Promise<void> {
      const ctx = activeContext;
      const timeoutMs = waitOpts.timeoutMs ?? 30_000;
      const state = waitOpts.state ?? "visible";
      const deadline = Date.now() + timeoutMs;

      if (!waitOpts.selector) {
        while (Date.now() <= deadline) {
          const ready = await callInPage<string>(ctx, "() => document.readyState");
          if (ready === "complete") return;
          if (Date.now() + 100 > deadline) break;
          await sleep(100);
        }
        throw new Error(`Timeout waiting for page load (${timeoutMs}ms)`);
      }

      const spec = resolveTargetSpec(waitOpts.selector, waitOpts.refMap ?? {}, ctx);
      while (Date.now() <= deadline) {
        const matched = await callInPage<boolean>(
          ctx,
          IN_PAGE_WAIT_FN,
          [spec, state],
        );
        if (matched) return;
        if (Date.now() + 100 > deadline) break;
        await sleep(100);
      }
      throw new Error(`Timeout waiting for "${waitOpts.selector}" to become ${state}.`);
    },

    async screenshot(shotOpts = {}): Promise<Buffer> {
      const ctx = activeContext;
      const res = await send("browsingContext.captureScreenshot", {
        context: ctx,
        ...(shotOpts.fullPage ? { origin: "document" } : {}),
      });
      const b64 = typeof res.data === "string" ? res.data : "";
      if (!b64) {
        throw new Error("Firefox browsingContext.captureScreenshot returned empty image data");
      }
      return Buffer.from(b64, "base64");
    },

    async tabs(tabOpts = {}): Promise<{ text: string; data?: RealFirefoxTabInfo[] }> {
      const act = tabOpts.action ?? "list";

      if (act === "new") {
        // Always open in background so focus is never stolen from the user, and register ownership
        // through createOwnedBackgroundTab so concurrent close() drains it cleanly.
        const newCtx = await createOwnedBackgroundTab();
        activeContext = newCtx;
        activeUrl = "about:blank";
        await subscribeOwnedContext(newCtx);
        if (tabOpts.url) {
          const navRes = await send("browsingContext.navigate", {
            context: newCtx,
            url: tabOpts.url,
            wait: "interactive",
          });
          if (activeContext === newCtx) {
            activeUrl = typeof navRes.url === "string" ? navRes.url : tabOpts.url;
          }
        }
        return { text: `Created new tab${tabOpts.url ? ` at ${tabOpts.url}` : ""}` };
      }

      const tree = await send("browsingContext.getTree", { maxDepth: 0 });
      const rawContexts = (tree.contexts as Array<{ context: string; url?: string }> | undefined) ?? [];

      if (act === "list") {
        const items: RealFirefoxTabInfo[] = rawContexts.map((c, i) => ({
          index: i,
          context: c.context,
          url: redactInventoryUrl(c.url ?? ""),
          owned: ownedContexts.has(c.context),
          active: c.context === activeContext,
        }));
        const lines = items.map(
          (t) => `${t.index}: ${t.url}${t.active ? " [active]" : ""}${t.owned ? " (bp)" : ""}`,
        );
        return {
          text: `Tabs (${items.length}):\n${lines.join("\n")}`,
          data: items,
        };
      }

      if (act === "switch") {
        if (tabOpts.index === undefined || tabOpts.index < 0 || tabOpts.index >= rawContexts.length) {
          throw new Error(`Invalid tab index. Valid range: 0-${rawContexts.length - 1}`);
        }
        // Switch bp's target context WITHOUT calling browsingContext.activate (never steal focus).
        const chosen = rawContexts[tabOpts.index];
        activeContext = chosen.context;
        activeUrl = chosen.url ?? activeUrl;
        return { text: `Switched to tab ${tabOpts.index}: ${redactInventoryUrl(activeUrl)}` };
      }

      if (act === "close") {
        const targetIdx =
          tabOpts.index ?? rawContexts.findIndex((c) => c.context === activeContext);
        if (targetIdx < 0 || targetIdx >= rawContexts.length) {
          throw new Error(`Invalid tab index. Valid range: 0-${rawContexts.length - 1}`);
        }
        const target = rawContexts[targetIdx];
        if (!ownedContexts.has(target.context)) {
          throw new Error(
            `Refusing to close tab ${targetIdx} (${redactInventoryUrl(target.url ?? "")}): tab was not opened by this bp session.`,
          );
        }
        if (ownedContexts.size <= 1) {
          throw new Error("Cannot close the last bp-owned tab (use session_destroy to close the session)");
        }
        if (closing || closed) throw new Error("WebDriver BiDi session is closing");
        await closeOwnedContext(target.context, DEFAULT_COMMAND_TIMEOUT_MS);
        if (activeContext === target.context) {
          const nextCtx = ownedContexts.values().next().value!;
          activeContext = nextCtx;
          await refreshContextUrl(nextCtx);
        }
        return { text: `Closed tab ${targetIdx}` };
      }

      throw new Error(`Unknown action: ${String(act)}`);
    },

    async close(): Promise<void> {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        if (closed) {
          await releaseRelaunch();
          if (lifecycle.strict) throw new Error("Remote Firefox transport lost; remote context/session cleanup could not be confirmed");
          return;
        }
        // Drain dispatched ownership changes before choosing the contexts to close.
        await Promise.allSettled([...pendingTabCreates, ...pendingContextCloses.values()]);
        const cleanupErrors: unknown[] = [];
        for (const ctx of Array.from(ownedContexts)) {
          await closeOwnedContext(ctx, 5_000).catch((e) => cleanupErrors.push(e));
        }
        await sendInternal("session.end", {}, 5_000).catch((e) => cleanupErrors.push(e));
        closed = true;
        if (!lifecycle.strict) ownedContexts.clear();
        try {
          if (lifecycle.strict) await closeAttachedSocket(ws);
          else ws.close();
        } catch (e) { cleanupErrors.push(e); }
        if (lifecycle.strict && (cleanupErrors.length || remoteOwnershipUncertain)) {
          throw new Error("Remote Firefox context/session cleanup could not be confirmed", { cause: cleanupErrors[0] });
        }
        await releaseRelaunch();
      })();
      return closePromise;
    },
  };
}

function toBidiLocalValue(val: unknown): Record<string, unknown> {
  if (val === undefined) return { type: "undefined" };
  if (val === null) return { type: "null" };
  if (typeof val === "boolean") return { type: "boolean", value: val };
  if (typeof val === "number") return { type: "number", value: val };
  if (typeof val === "string") return { type: "string", value: val };
  if (Array.isArray(val)) return { type: "array", value: val.map((item) => toBidiLocalValue(item)) };
  if (typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, toBidiLocalValue(v)]);
    return { type: "object", value: entries };
  }
  return { type: "string", value: String(val) };
}
