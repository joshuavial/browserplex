#!/usr/bin/env node
// Owned Firefox upload fixture for browserplex-v6w. Run only after the driver
// safety review. This process does not build, install, or launch Firefox by itself
// when imported; executing this file is the fixture.
//
// Mac effects while it runs:
// - Uses /Applications/Firefox.app/Contents/MacOS/firefox, or FIREFOX_BIN when that
//   variable resolves to that same binary. Refuses versions/source stamps not reviewed here.
//   It does not search for a browser or a personal profile.
// - Spawns that binary as a detached process group:
//   -headless -no-remote -profile <owned temp profile> --remote-debugging-port 0
// - Gives Firefox and the CLI a credential-free environment: private HOME, TMPDIR,
//   and BROWSERPLEX_DIR, plus PATH, LANG, crash-reporter off, MOZ_NO_REMOTE, and
//   MOZ_HEADLESS. Nothing else is inherited.
// - Writes crash-reporter, telemetry, update, and default-browser-check prefs only
//   inside the owned profile. It does not change the macOS default browser, Keychain,
//   permissions, personal Firefox, signing, or AMO.
// - Listens on 127.0.0.1 for one synthetic page and on an owned Unix socket.
// - The socket is a test wire bridge in this process. It is not the production daemon
//   and it does not start the reaper. The CLI is a child that connects to the bridge.
//
// Cleanup, always, before the summary line:
// 1. session_destroy only the named session, which closes only bp-owned tabs.
// 2. Destroy the bridge client sockets and that exact socket server, then unlink that socket.
// 3. Close the localhost HTTP server.
// 4. SIGTERM only the spawned Firefox process group and owned CLI pids (pid > 1).
// 5. Wait up to 5s. If any of those are still alive, SIGKILL the same pids and fail the probe.
// 6. Prove those pids are gone, then delete only the owned temp directory.
//
// Requires an existing `npm run build` (dist/). It does not compile or install.
// spawnSync is not used: a synchronous CLI wait deadlocks this bridge.

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, connect as connectTcp } from 'node:net';
import { access, chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const BUDGET_MS = 120_000;
const SESSION = 'bp-qa-firefox-upload';
const DEFAULT_FIREFOX_BIN = '/Applications/Firefox.app/Contents/MacOS/firefox';
const MARKER_NAME = 'Owned upload marker';
const SPACE_NAME = 'synthetic note.txt';
const UNICODE_NAME = 'synthetic café.txt';
const SINGLE_NAME = 'synthetic one.txt';
const SPACE_TEXT = 'synthetic space file\n';
const UNICODE_TEXT = 'synthetic unicode file\n';
const SINGLE_TEXT = 'synthetic single file\n';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const summary = {
  passed: false,
  bodyPassed: false,
  stage: 'preflight',
  category: null,
  nodeMajor: Number(process.versions.node.split('.')[0]),
  buildPresent: false,
  wireBridge: true,
  daemonLifecycleCovered: false,
  productionDaemonLaunched: false,
  relaunch: false,
  realFirefoxVersion: null,
  cliSuccessObserved: false,
  cliFailureObserved: false,
  multiFileCount: 0,
  multiNamesMatch: false,
  multiSizesMatch: false,
  multiBytesMatch: false,
  multiInputEvents: 0,
  multiChangeEvents: 0,
  multiClickEvents: 0,
  chooserRequested: false,
  singleFileCount: 0,
  singleSelectionObserved: false,
  multipleOnSingleRejected: false,
  missingFileRejected: false,
  missingSelectorRejected: false,
  wrongTargetRejected: false,
  clearAccepted: false,
  clearCount: null,
  snapshotRef: false,
  documentHidden: null,
  visibilityState: null,
  cropperEmulated: true,
  cropperOpened: false,
  backgroundUiLimit: 'file-selection-on-a-hidden-document-does-not-establish-cropper-or-publish',
  xPostAttempted: false,
  amoClaimed: false,
  forcedKill: false,
  firefoxExited: false,
  cliExited: false,
  temporaryStateCleaned: false,
  ownedPidsRemaining: 0,
  elapsedMs: 0,
};

class QaError extends Error {
  constructor(stage, category) {
    super(category);
    this.stage = stage;
    this.category = category;
  }
}

const startedAt = Date.now();
let stage = 'preflight';
let rootDir = '';
let homeDir = '';
let tmpDir = '';
let bpDir = '';
let profileDir = '';
let filesDir = '';
let socketPath = '';
let firefoxPid = 0;
let firefoxPgid = 0;
let firefoxSpawned = false;
let httpServer = null;
let bridgeServer = null;
const bridgeSockets = new Set();
const cliPids = new Set();
let modules = null;
let printed = false;
let cleanupTask = null;
let stopping = false;
let cliGuard = '';
let budgetTimer = null;

function remain() {
  return BUDGET_MS - (Date.now() - startedAt);
}

function at(next) {
  if (stopping) throw new QaError(next, 'cleanup');
  stage = next;
  summary.stage = next;
  if (remain() < 20_000) throw new QaError(next, 'timeout');
}

function owned(dir) {
  const resolved = path.resolve(dir);
  const base = path.resolve(rootDir);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new QaError(stage, 'preflight');
  }
  return resolved;
}

function allowEnv() {
  const nodeBinDir = path.dirname(process.execPath);
  return {
    PATH: `${nodeBinDir}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: homeDir,
    TMPDIR: tmpDir,
    BROWSERPLEX_DIR: bpDir,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    BROWSERPLEX_NODE_PINNED: '1',
    MOZ_CRASHREPORTER_DISABLE: '1',
    MOZ_CRASHREPORTER_NO_REPORT: '1',
    MOZ_NO_REMOTE: '1',
    MOZ_HEADLESS: '1',
    BROWSERPLEX_REAP_IDLE_MS: '0',
    AI_TASK: 'browserplex-v6w: owned loopback upload QA child',
    AI_TASK_PRIORITY: 'high',
  };
}

function positivePid(pid) {
  return Number.isInteger(pid) && pid > 1;
}

function signalPid(pid, signal) {
  if (!positivePid(pid)) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw error;
  }
}

function signalGroup(pgid, signal) {
  if (!positivePid(pgid)) return false;
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw error;
  }
}

function pidAlive(pid) {
  if (!positivePid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

function groupAlive(pgid) {
  if (!positivePid(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function waitUntil(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await delay(50);
  }
  return check();
}

function bound(promise, ms, failStage) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new QaError(failStage, 'timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function firefoxBin() {
  // Bind the startup-boundary review to this installed build, not any arbitrary executable.
  const raw = process.env.FIREFOX_BIN || DEFAULT_FIREFOX_BIN;
  if (!path.isAbsolute(raw) || realpathSync(raw) !== realpathSync(DEFAULT_FIREFOX_BIN)) {
    throw new QaError('firefox-bin', 'unreviewed-build');
  }
  const resources = path.resolve(path.dirname(DEFAULT_FIREFOX_BIN), '../Resources');
  const app = readFileSync(path.join(resources, 'application.ini'), 'utf8');
  const platform = readFileSync(path.join(resources, 'platform.ini'), 'utf8');
  const expectedStamp = '7a5e357cc05ed44e67d9b67ab2b68a53af1df835';
  if (!/^Version=161\.0\.1\s*$/m.test(app) ||
      !app.includes('SourceStamp=' + expectedStamp) || !platform.includes('SourceStamp=' + expectedStamp)) {
    throw new QaError('firefox-bin', 'unreviewed-build');
  }
  return raw;
}

function requireBuild() {
  const files = {
    cli: path.join(ROOT, 'dist/cli/index.js'),
    dispatch: path.join(ROOT, 'dist/core/dispatch.js'),
    actions: path.join(ROOT, 'dist/core/actions.js'),
    firefox: path.join(ROOT, 'dist/core/real-firefox.js'),
    protocol: path.join(ROOT, 'dist/daemon/protocol.js'),
    sessions: path.join(ROOT, 'dist/core/sessions.js'),
  };
  for (const file of Object.values(files)) {
    if (!existsSync(file)) throw new QaError('build', 'build-missing');
  }
  const checks = [
    [files.cli, 'DaemonClient'],
    [files.dispatch, 'browser_file_upload'],
    [files.actions, 'browserFileUpload'],
    [files.actions, '.upload('],
    [files.firefox, 'async upload'],
    [files.firefox, 'input.setFiles'],
    [files.protocol, 'LineDecoder'],
    [files.protocol, 'encodeMessage'],
    [files.sessions, 'sessionManager'],
  ];
  for (const [file, needle] of checks) {
    if (!readFileSync(file, 'utf8').includes(needle)) throw new QaError('build', 'build-missing');
  }
  summary.buildPresent = true;
  return files;
}

function pageHtml() {
  return `<!doctype html>
<meta charset="utf-8">
<title>bp owned upload fixture</title>
<button type="button" id="marker" role="button" aria-label="${MARKER_NAME}" data-bp-click="0">${MARKER_NAME}</button>
<input id="multi" type="file" multiple hidden data-bp-input="0" data-bp-change="0" data-bp-click="0">
<input id="single" type="file" hidden data-bp-input="0" data-bp-change="0" data-bp-click="0">
<div id="cropper" hidden data-opened="0">synthetic cropper</div>
<script>
document.documentElement.dataset.bpChooser = '0';
window.fetch = function () { return Promise.reject(new Error('blocked')); };
window.navigator.sendBeacon = function () { return false; };
XMLHttpRequest.prototype.open = function () { throw new Error('blocked'); };
window.showOpenFilePicker = function () {
  document.documentElement.dataset.bpChooser = '1';
  return Promise.reject(new Error('chooser'));
};
function bump(el, key) { el.dataset[key] = String(Number(el.dataset[key] || '0') + 1); }
function watch(el, crop) {
  el.addEventListener('click', function () {
    bump(el, 'bpClick');
    document.documentElement.dataset.bpChooser = '1';
  });
  el.addEventListener('input', function () { bump(el, 'bpInput'); });
  el.addEventListener('change', function () {
    bump(el, 'bpChange');
    if (!crop) return;
    if (document.hidden) crop.dataset.opened = '0';
    else { crop.hidden = false; crop.dataset.opened = '1'; }
  });
}
watch(document.getElementById('multi'), document.getElementById('cropper'));
watch(document.getElementById('single'), null);
document.getElementById('marker').addEventListener('click', function () {
  bump(document.getElementById('marker'), 'bpClick');
});
</script>`;
}

const READ_STATE = `(async () => {
  const read = async (id) => {
    const el = document.getElementById(id);
    const files = [];
    for (const file of Array.from(el.files || [])) {
      files.push({ name: file.name, size: file.size, text: await file.text() });
    }
    return {
      count: files.length,
      inputEvents: Number(el.dataset.bpInput || 0),
      changeEvents: Number(el.dataset.bpChange || 0),
      clickEvents: Number(el.dataset.bpClick || 0),
      files,
    };
  };
  const crop = document.getElementById('cropper');
  const marker = document.getElementById('marker');
  const visibility = document.visibilityState;
  return {
    hidden: document.hidden === true,
    visibilityState: visibility === 'hidden' || visibility === 'visible' || visibility === 'prerender' || visibility === 'unloaded' ? visibility : 'other',
    chooser: document.documentElement.dataset.bpChooser === '1',
    cropperOpened: crop.dataset.opened === '1',
    markerClicks: Number(marker.dataset.bpClick || 0),
    multi: await read('multi'),
    single: await read('single'),
  };
})()`;

export function ownedCliGuardSource(clientUrl) {
  return 'import { DaemonClient } from ' + JSON.stringify(clientUrl) +
    ';\nDaemonClient.prototype.connect = async function () { ' +
    'if (!await this.connectExisting()) throw new Error("Owned QA bridge unavailable"); };\n';
}

async function loadModules(files) {
  process.env.HOME = homeDir;
  process.env.TMPDIR = tmpDir;
  process.env.BROWSERPLEX_DIR = bpDir;
  process.env.BROWSERPLEX_NODE_PINNED = '1';
  const protocol = await import(pathToFileURL(files.protocol).href);
  const dispatch = await import(pathToFileURL(files.dispatch).href);
  const sessions = await import(pathToFileURL(files.sessions).href);
  socketPath = protocol.SOCKET_PATH;
  const expected = path.join(bpDir, 'daemon.sock');
  if (socketPath !== expected || Buffer.byteLength(socketPath) > 100) {
    throw new QaError('socket-path', 'preflight');
  }
  if (typeof protocol.encodeMessage !== 'function' || typeof protocol.LineDecoder !== 'function') {
    throw new QaError('build', 'build-missing');
  }
  if (typeof dispatch.actionDispatch?.session_create !== 'function') {
    throw new QaError('build', 'build-missing');
  }
  if (typeof dispatch.actionDispatch?.browser_file_upload !== 'function') {
    throw new QaError('build', 'build-missing');
  }
  modules = { protocol, actionDispatch: dispatch.actionDispatch, sessionManager: sessions.sessionManager };
}

function toResponse(line) {
  let id = null;
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === 'object' && typeof parsed.id === 'number') id = parsed.id;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'number' || typeof parsed.tool !== 'string') {
      return { id, ok: false, error: 'bad-request' };
    }
    if (parsed.args !== undefined && (typeof parsed.args !== 'object' || parsed.args === null || Array.isArray(parsed.args))) {
      return { id, ok: false, error: 'bad-request' };
    }
    const action = modules.actionDispatch[parsed.tool];
    if (typeof action !== 'function') return { id, ok: false, error: 'unknown-tool' };
    return action(parsed.args ?? {}).then((result) => {
      const response = { id, ok: true, text: result?.text, data: result?.data };
      if (result?.image?.base64) {
        response.imageBase64 = result.image.base64;
        response.mimeType = result.image.mimeType;
      }
      return response;
    }).catch((error) => ({
      id,
      ok: false,
      error: error instanceof Error ? error.message : 'error',
    }));
  } catch {
    return Promise.resolve({ id, ok: false, error: 'bad-request' });
  }
}

async function startBridge() {
  if (stopping) throw new QaError('bridge', 'cleanup');
  await mkdir(bpDir, { recursive: true });
  await unlink(socketPath).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
  });
  const { LineDecoder, encodeMessage } = modules.protocol;
  bridgeServer = createNetServer((socket) => {
    bridgeSockets.add(socket);
    socket.on('close', () => bridgeSockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const decoder = new LineDecoder();
    let chain = Promise.resolve();
    socket.on('data', (chunk) => {
      chain = chain.then(async () => {
        const lines = decoder.push(chunk);
        for (const line of lines) {
          const response = await toResponse(line);
          if (!socket.destroyed) socket.write(encodeMessage(response));
        }
      }).catch(() => {
        if (!socket.destroyed) {
          socket.end(encodeMessage({ id: null, ok: false, error: 'bad-request' }));
        }
      });
    });
  });
  await new Promise((resolve, reject) => {
    bridgeServer.once('error', reject);
    bridgeServer.listen(socketPath, () => resolve());
  });
  await chmod(socketPath, modules.protocol.SOCKET_MODE ?? 0o600);
}

async function startHttp() {
  if (stopping) throw new QaError('http', 'cleanup');
  const html = pageHtml();
  httpServer = createHttpServer((request, response) => {
    const host = request.headers.host ?? '';
    if (request.method !== 'GET' || !host.startsWith('127.0.0.1:') || (request.url !== '/' && request.url !== '/index.html')) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('not found');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(html);
  });
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const address = httpServer.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
    throw new QaError('http', 'preflight');
  }
  return `http://127.0.0.1:${address.port}/`;
}

async function startFirefox(bin) {
  if (stopping) throw new QaError('firefox-spawn', 'cleanup');
  const child = spawn(bin, [
    '-headless',
    '-no-remote',
    '-profile',
    profileDir,
    '--remote-debugging-port',
    '0',
  ], {
    detached: true,
    stdio: 'ignore',
    env: allowEnv(),
    cwd: tmpDir,
  });
  child.once('error', () => {});
  if (!positivePid(child.pid)) throw new QaError('firefox-spawn', 'firefox-bin');
  firefoxPid = child.pid;
  firefoxPgid = child.pid;
  firefoxSpawned = true;
  child.unref();
}

function portOpen(port) {
  return new Promise((resolve) => {
    const client = connectTcp({ host: '127.0.0.1', port });
    const finish = (ok) => {
      client.destroy();
      resolve(ok);
    };
    client.setTimeout(400, () => finish(false));
    client.once('connect', () => finish(true));
    client.once('error', () => finish(false));
  });
}

async function endpointReady() {
  const file = path.join(profileDir, 'WebDriverBiDiServer.json');
  const deadline = Date.now() + Math.min(25_000, Math.max(0, remain() - 20_000));
  while (Date.now() < deadline) {
    let parsed = null;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.ws_host === 'string' && parsed.ws_host !== '127.0.0.1') {
        throw new QaError('bidi-host', 'endpoint');
      }
      const port = Number(parsed.ws_port);
      if (parsed.ws_host === '127.0.0.1' && Number.isInteger(port) && port >= 1 && port <= 65535) {
        if (await portOpen(port)) {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
          const opened = await new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), 1000);
            ws.addEventListener('open', () => { clearTimeout(timer); resolve(true); }, { once: true });
            ws.addEventListener('error', () => { clearTimeout(timer); resolve(false); }, { once: true });
          });
          ws.close();
          if (opened) return `ws://127.0.0.1:${port}/session`;
        }
      }
    }
    await delay(100);
  }
  throw new QaError('bidi-endpoint', 'endpoint');
}

async function callAction(tool, args, ms, failStage) {
  const action = modules.actionDispatch[tool];
  if (typeof action !== 'function') throw new QaError(failStage, 'build-missing');
  return bound(action(args), ms, failStage);
}

async function readState() {
  const result = await callAction('browser_evaluate', { session: SESSION, script: READ_STATE }, 10_000, 'evaluate');
  const data = result?.data && typeof result.data === 'object' ? result.data : null;
  if (!data || !data.multi || !data.single) throw new QaError('evaluate', 'command');
  return data;
}

function fileStats(actual, expected) {
  const files = Array.isArray(actual) ? actual : [];
  const byName = new Map(files.map((file) => [file?.name, file]));
  const names = files.length === expected.length && expected.every((file) => byName.has(file.name));
  const sizes = names && expected.every((file) => byName.get(file.name)?.size === file.size);
  const bytes = sizes && expected.every((file) => byName.get(file.name)?.text === file.text);
  return { names, sizes, bytes };
}

function runCli(args, timeoutMs) {
  if (stopping) throw new QaError('cli', 'cleanup');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', cliGuard, path.join(ROOT, 'dist/cli/index.js'), ...args], {
      cwd: tmpDir,
      env: allowEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.once('error', () => {});
    if (!positivePid(child.pid)) {
      reject(new QaError('cli', 'command'));
      return;
    }
    cliPids.add(child.pid);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (out.length < 65_536) out += chunk;
    });
    child.stderr.on('data', () => {});
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cliPids.delete(child.pid);
      resolve(value);
    };
    const timer = setTimeout(() => {
      signalPid(child.pid, 'SIGTERM');
      setTimeout(() => {
        if (pidAlive(child.pid)) {
          signalPid(child.pid, 'SIGKILL');
          summary.forcedKill = true;
        }
      }, 1000);
    }, timeoutMs);
    child.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new QaError('cli', 'command'));
    });
    child.once('close', (code) => settle({ code: code ?? 1, out }));
  });
}

function cliJson(out) {
  const start = out.indexOf('{');
  const end = out.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(out.slice(start, end + 1));
    if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean') return null;
    return value;
  } catch {
    return null;
  }
}

async function closeNamedSession() {
  if (!modules?.actionDispatch || !modules.sessionManager) return;
  const names = modules.sessionManager.list().map((item) => item.name).filter((name) => name === SESSION);
  if (names.length === 0) return;
  await bound(modules.actionDispatch.session_destroy({ name: SESSION }), 8_000, 'cleanup');
}

async function stopBridge() {
  for (const socket of bridgeSockets) socket.destroy();
  bridgeSockets.clear();
  if (bridgeServer) {
    const server = bridgeServer;
    bridgeServer = null;
    await bound(new Promise((resolve) => server.close(() => resolve())), 2000, 'cleanup');
  }
  if (socketPath && socketPath === path.join(bpDir, 'daemon.sock')) {
    await unlink(socketPath).catch(() => {});
  }
}

async function stopHttp() {
  if (!httpServer) return;
  const server = httpServer;
  httpServer = null;
  const closed = new Promise((resolve) => server.close(() => resolve()));
  server.closeAllConnections();
  await bound(closed, 2000, 'cleanup');
}

function signalOwned(kind, pid, signal) {
  try {
    return kind === 'group' ? signalGroup(pid, signal) : signalPid(pid, signal);
  } catch {
    summary.category = summary.category ?? 'cleanup';
    return false;
  }
}

async function stopChildren() {
  for (const pid of [...cliPids]) {
    if (pidAlive(pid)) signalOwned('pid', pid, 'SIGTERM');
  }
  if (firefoxSpawned && (pidAlive(firefoxPid) || groupAlive(firefoxPgid))) {
    signalOwned('group', firefoxPgid, 'SIGTERM');
  }
  const gone = () => [...cliPids].every((pid) => !pidAlive(pid)) && !pidAlive(firefoxPid) && !groupAlive(firefoxPgid);
  if (!await waitUntil(gone, 5_000)) {
    for (const pid of [...cliPids]) {
      if (pidAlive(pid)) {
        signalOwned('pid', pid, 'SIGKILL');
        summary.forcedKill = true;
      }
    }
    if (pidAlive(firefoxPid) || groupAlive(firefoxPgid)) {
      signalOwned('group', firefoxPgid, 'SIGKILL');
      summary.forcedKill = true;
    }
    await waitUntil(gone, 2_000);
  }
  summary.cliExited = [...cliPids].every((pid) => !pidAlive(pid));
  summary.firefoxExited = !firefoxSpawned || (!pidAlive(firefoxPid) && !groupAlive(firefoxPgid));
  const liveCli = [...cliPids].filter((pid) => pidAlive(pid)).length;
  const liveFirefox = summary.firefoxExited ? 0 : 1;
  summary.ownedPidsRemaining = liveCli + liveFirefox;
}

async function doCleanup() {
  try {
    await closeNamedSession();
  } catch {
    summary.category = summary.category ?? 'cleanup';
  }
  try {
    await stopBridge();
  } catch {
    summary.category = summary.category ?? 'cleanup';
  }
  try {
    await stopHttp();
  } catch {
    summary.category = summary.category ?? 'cleanup';
  }
  try {
    await stopChildren();
  } catch {
    summary.firefoxExited = false;
    summary.category = summary.category ?? 'cleanup';
  }
  if (summary.firefoxExited && summary.cliExited && summary.ownedPidsRemaining === 0 && rootDir) {
    try {
      await rm(rootDir, { recursive: true, force: true });
      summary.temporaryStateCleaned = !existsSync(rootDir);
    } catch {
      summary.temporaryStateCleaned = false;
      summary.category = summary.category ?? 'cleanup';
    }
  } else if (!rootDir) {
    summary.firefoxExited = true;
    summary.cliExited = true;
    summary.temporaryStateCleaned = true;
  }
}

function cleanup() {
  stopping = true;
  if (!cleanupTask) cleanupTask = doCleanup();
  return cleanupTask;
}

function applyError(error) {
  if (error instanceof QaError) {
    summary.stage = error.stage;
    summary.category = error.category;
    return;
  }
  summary.stage = stage;
  summary.category = 'command';
}

function finish() {
  if (printed) return;
  printed = true;
  summary.elapsedMs = Date.now() - startedAt;
  summary.relaunch = false;
  summary.productionDaemonLaunched = false;
  summary.daemonLifecycleCovered = false;
  summary.xPostAttempted = false;
  summary.amoClaimed = false;
  summary.passed = summary.bodyPassed === true
    && summary.forcedKill === false
    && summary.firefoxExited === true
    && summary.cliExited === true
    && summary.temporaryStateCleaned === true
    && summary.ownedPidsRemaining === 0
    && summary.category === null;
  if (budgetTimer) clearTimeout(budgetTimer);
  process.stdout.write(`${JSON.stringify(summary)}\n`, () => {
    process.exit(summary.passed ? 0 : 1);
  });
}

async function run() {
  at('preflight');
  if (process.platform !== 'darwin') throw new QaError('platform', 'preflight');
  if (summary.nodeMajor !== 24) throw new QaError('node', 'preflight');
  const files = requireBuild();
  const bin = firefoxBin();
  try {
    await access(bin);
  } catch {
    throw new QaError('firefox-bin', 'firefox-bin');
  }

  at('fixture');
  rootDir = await mkdtemp(path.join(tmpdir(), 'bpffup-'));
  homeDir = owned(path.join(rootDir, 'h'));
  tmpDir = owned(path.join(rootDir, 't'));
  bpDir = owned(path.join(rootDir, 'b'));
  profileDir = owned(path.join(rootDir, 'p'));
  filesDir = owned(path.join(rootDir, 'f'));
  await mkdir(homeDir, { recursive: true });
  await mkdir(tmpDir, { recursive: true });
  await mkdir(bpDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await mkdir(filesDir, { recursive: true });
  await writeFile(path.join(profileDir, 'user.js'), [
    // Before NSS startup: disable OS certificate/key stores and use no certificate database.
    // Exact Firefox 161.0.1 source proof is linked in docs/real-firefox.md.
    'user_pref("security.osclientcerts.autoload", false);',
    'user_pref("security.enterprise_roots.enabled", false);',
    'user_pref("security.nocertdb", true);',
    'user_pref("signon.rememberSignons", false);',
    'user_pref("extensions.formautofill.addresses.enabled", false);',
    'user_pref("extensions.formautofill.creditCards.enabled", false);',
    'user_pref("app.update.disabledForTesting", true);',
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.healthreport.uploadEnabled", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);',
    'user_pref("toolkit.crashreporter.enabled", false);',
    'user_pref("browser.crashReports.unsubmittedCheck.enabled", false);',
    'user_pref("app.update.enabled", false);',
    'user_pref("app.update.auto", false);',
    'user_pref("browser.safebrowsing.downloads.enabled", false);',
    'user_pref("browser.safebrowsing.malware.enabled", false);',
    'user_pref("browser.safebrowsing.phishing.enabled", false);',
    'user_pref("browser.startup.page", 0);',
    'user_pref("browser.startup.homepage", "about:blank");',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    '',
  ].join('\n'));
  const spacePath = owned(path.join(filesDir, SPACE_NAME));
  const unicodePath = owned(path.join(filesDir, UNICODE_NAME));
  const singlePath = owned(path.join(filesDir, SINGLE_NAME));
  const missingPath = owned(path.join(filesDir, 'synthetic missing.txt'));
  await writeFile(spacePath, SPACE_TEXT);
  await writeFile(unicodePath, UNICODE_TEXT);
  await writeFile(singlePath, SINGLE_TEXT);
  const expectedMulti = [
    { name: SPACE_NAME, size: Buffer.byteLength(SPACE_TEXT), text: SPACE_TEXT },
    { name: UNICODE_NAME, size: Buffer.byteLength(UNICODE_TEXT), text: UNICODE_TEXT },
  ];
  const expectedSingle = [{ name: SINGLE_NAME, size: Buffer.byteLength(SINGLE_TEXT), text: SINGLE_TEXT }];

  at('bridge');
  await loadModules(files);
  // A missing/closing test bridge must never trigger the CLI's production-daemon fallback.
  cliGuard = owned(path.join(tmpDir, 'owned-cli-connection.mjs'));
  await writeFile(cliGuard, ownedCliGuardSource(
    pathToFileURL(path.join(ROOT, 'dist/daemon/client.js')).href));
  await startBridge();
  const pageUrl = await startHttp();

  at('firefox-spawn');
  await startFirefox(bin);
  const wsUrl = await endpointReady();
  if (!wsUrl.startsWith('ws://127.0.0.1:') || !wsUrl.endsWith('/session')) {
    throw new QaError('bidi-endpoint', 'endpoint');
  }

  at('session-create');
  const createArgs = {
    name: SESSION,
    type: 'real-firefox',
    wsUrl,
    firefoxProfile: profileDir,
    relaunch: false,
  };
  if (createArgs.relaunch !== false || createArgs.wsUrl !== wsUrl || createArgs.firefoxProfile !== profileDir) {
    throw new QaError('session-create', 'session');
  }
  await callAction('session_create', createArgs, 20_000, 'session-create');
  const listed = modules.sessionManager.list();
  if (listed.length !== 1 || listed[0].name !== SESSION || listed[0].type !== 'real-firefox') {
    throw new QaError('session-create', 'session');
  }

  at('navigate');
  await callAction('browser_navigate', { session: SESSION, url: pageUrl }, 15_000, 'navigate');
  const versionResult = await callAction('browser_evaluate', { session: SESSION, script: 'navigator.userAgent' }, 8_000, 'version');
  const userAgent = typeof versionResult?.data === 'string' ? versionResult.data : '';
  const version = /Firefox\/(\d+\.\d+(?:\.\d+)?)/.exec(userAgent);
  summary.realFirefoxVersion = version ? version[1] : null;

  at('snapshot');
  await callAction('browser_snapshot', { session: SESSION }, 10_000, 'snapshot');
  const current = modules.sessionManager.getOrThrow(SESSION);
  const ref = Object.entries(current.refMap ?? {}).find(([, entry]) => entry?.role === 'button' && entry?.name === MARKER_NAME);
  summary.snapshotRef = Boolean(ref);
  if (!ref) throw new QaError('snapshot', 'assertion');
  const refSelector = ref[0].startsWith('@') ? ref[0] : `@${ref[0]}`;

  at('cli-success');
  const uploaded = await runCli([
    'upload',
    '#multi',
    '--file',
    spacePath,
    '--file',
    unicodePath,
    '--session',
    SESSION,
    '--timeout',
    '5000',
    '--json',
  ], 15_000);
  const uploadedJson = cliJson(uploaded.out);
  summary.cliSuccessObserved = uploaded.code === 0 && uploadedJson?.ok === true;
  if (!summary.cliSuccessObserved) throw new QaError('cli-success', 'assertion');

  at('multi-files');
  const multi = await readState();
  summary.multiFileCount = multi.multi.count;
  summary.multiInputEvents = multi.multi.inputEvents;
  summary.multiChangeEvents = multi.multi.changeEvents;
  summary.multiClickEvents = multi.multi.clickEvents;
  summary.chooserRequested = multi.chooser === true;
  summary.documentHidden = multi.hidden === true;
  summary.visibilityState = multi.visibilityState;
  summary.cropperOpened = multi.cropperOpened === true;
  const multiStats = fileStats(multi.multi.files, expectedMulti);
  summary.multiNamesMatch = multiStats.names;
  summary.multiSizesMatch = multiStats.sizes;
  summary.multiBytesMatch = multiStats.bytes;
  if (!multiStats.bytes || multi.multi.inputEvents < 1 || multi.multi.changeEvents < 1) {
    throw new QaError('multi-files', 'assertion');
  }
  if (multi.multi.clickEvents !== 0 || multi.chooser || multi.markerClicks !== 0) {
    throw new QaError('multi-click', 'assertion');
  }

  at('single-file');
  await callAction('browser_file_upload', {
    session: SESSION,
    selector: '#single',
    files: [singlePath],
    timeout: 5000,
  }, 10_000, 'single-file');
  const single = await readState();
  const singleStats = fileStats(single.single.files, expectedSingle);
  summary.singleFileCount = single.single.count;
  summary.singleSelectionObserved = single.single.count === 1
    && singleStats.bytes
    && single.single.inputEvents >= 1
    && single.single.changeEvents >= 1
    && single.single.clickEvents === 0;
  if (!summary.singleSelectionObserved) throw new QaError('single-file', 'assertion');

  at('single-reject');
  let rejected = false;
  try {
    await callAction('browser_file_upload', {
      session: SESSION,
      selector: '#single',
      files: [spacePath, unicodePath],
      timeout: 4000,
    }, 8_000, 'single-reject');
  } catch (error) {
    if (error instanceof QaError && error.category === 'timeout') throw error;
    rejected = true;
  }
  const afterReject = await readState();
  summary.multipleOnSingleRejected = rejected
    && afterReject.single.count === 1
    && fileStats(afterReject.single.files, expectedSingle).bytes;
  if (!summary.multipleOnSingleRejected) throw new QaError('single-reject', 'assertion');

  at('missing-file');
  const missing = await runCli([
    'upload',
    '#multi',
    '--file',
    missingPath,
    '--session',
    SESSION,
    '--timeout',
    '4000',
    '--json',
  ], 12_000);
  const missingJson = cliJson(missing.out);
  const afterMissing = await readState();
  summary.missingFileRejected = missing.code !== 0
    && missingJson?.ok === false
    && fileStats(afterMissing.multi.files, expectedMulti).bytes;
  summary.cliFailureObserved = summary.missingFileRejected;
  if (!summary.cliFailureObserved) throw new QaError('missing-file', 'assertion');

  at('missing-selector');
  let missingSelector = false;
  try {
    await callAction('browser_file_upload', {
      session: SESSION,
      selector: '#bp-no-such-input',
      files: [singlePath],
      timeout: 700,
    }, 5_000, 'missing-selector');
  } catch (error) {
    if (error instanceof QaError && error.category === 'timeout') throw error;
    missingSelector = error instanceof Error && error.message.startsWith('Timeout waiting for file input');
  }
  summary.missingSelectorRejected = missingSelector;
  if (!summary.missingSelectorRejected) throw new QaError('missing-selector', 'assertion');

  at('wrong-target');
  let wrongTarget = false;
  try {
    await callAction('browser_file_upload', {
      session: SESSION,
      selector: refSelector,
      files: [singlePath],
      timeout: 1000,
    }, 5_000, 'wrong-target');
  } catch (error) {
    if (error instanceof QaError && error.category === 'timeout') throw error;
    wrongTarget = true;
  }
  const afterWrong = await readState();
  summary.wrongTargetRejected = wrongTarget && afterWrong.markerClicks === 0 && afterWrong.chooser === false;
  if (!summary.wrongTargetRejected) throw new QaError('wrong-target', 'assertion');

  at('clear');
  await callAction('browser_file_upload', {
    session: SESSION,
    selector: '#multi',
    files: [],
    timeout: 4000,
  }, 8_000, 'clear');
  const cleared = await readState();
  summary.clearCount = cleared.multi.count;
  summary.clearAccepted = cleared.multi.count === 0;
  summary.documentHidden = cleared.hidden === true;
  summary.visibilityState = cleared.visibilityState;
  summary.cropperOpened = summary.cropperOpened || cleared.cropperOpened === true;
  summary.chooserRequested = summary.chooserRequested || cleared.chooser === true;
  if (!summary.clearAccepted || summary.chooserRequested || cleared.markerClicks !== 0) {
    throw new QaError('clear', 'assertion');
  }
  summary.bodyPassed = true;
  summary.stage = 'done';
}

// Importing a QA script for inspection must not start a fixture or install signal handlers.
let isMain = false;
try { isMain = Boolean(process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))); } catch {}
if (isMain) {
  process.on('SIGINT', () => {
    applyError(new QaError('signal', 'cleanup'));
    cleanup().then(finish);
  });
  process.on('SIGTERM', () => {
    applyError(new QaError('signal', 'cleanup'));
    cleanup().then(finish);
  });

  const budgetExceeded = new Promise((_, reject) => {
    budgetTimer = setTimeout(() => reject(new QaError(stage, 'timeout')), BUDGET_MS);
  });
  budgetExceeded.catch(() => {});

  Promise.race([run(), budgetExceeded]).catch((error) => {
    applyError(error);
  }).then(() => {
    if (budgetTimer) clearTimeout(budgetTimer);
    return cleanup();
  }).then(finish);
}
