// Focused, bounded mock-backend validation before the full suite. Uses only an already installed
// exact Electron distribution and startup mock-keychain flag. Compiles a named read-only window
// metadata observer; launches the hidden fixture with temporary home/profile/state. No installing
// resolver, OS Keychain action, permission request, screenshot/title, real profile or AMO access.
// Observes through verified shutdown; owned-only TERM/KILL escalation is a failed probe, not a pass.
// Removes temporary data only after all tracked/descendant Electron processes have exited.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron } from 'playwright';
import { verifiedElectronExecutable } from './electron-test-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(path.join(tmpdir(), 'bp-electron-no-keychain-'));
const observer = path.join(home, 'bp-electron-dialog-observer');
const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home,
  TMPDIR: home, LANG: 'en_US.UTF-8', AI_TASK: 'browserplex-76z.2: verified-mock Electron no-dialog probe' };
const owned = new Set();
let app, timer, launchPromise, launchSettled = true, shutdownStarted = false, stage = 'preflight', violation = false, samples = 0;
let failureStage = null;
let failureDiagnostics = [];
let cryptoResult = { syncRoundTrip: false, asyncRoundTrip: false, threw: false };
let bodyPassed = false, shutdownPassed = true, cleaned = false, remaining = 0;
let maxOwnedWindows = 0, maxCredentialWindows = 0, forcedSignals = 0;
async function bounded(promise, ms) {
  let timeout;
  try { return await Promise.race([promise, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Probe deadline')), ms); })]); }
  finally { clearTimeout(timeout); }
}
function processTree() {
  const output = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,comm='], { env, encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024 });
  const rows = output.trim().split('\n').map(line => {
    const fields = line.trim().split(/\s+/); return { pid: Number(fields[0]), parent: Number(fields[1]), executable: fields.slice(2).join(' ') };
  });
  const tree = [process.pid];
  for (let i = 0; i < tree.length; i++) for (const row of rows) if (row.parent === tree[i]) tree.push(row.pid);
  const descendants = rows.filter(row => tree.includes(row.pid));
  for (const row of descendants) if (row.executable.includes('Electron') || row.executable.includes('bp-electron-fixture')) owned.add(row.pid);
  return descendants;
}
function liveOwned() {
  processTree();
  return [...owned].filter(pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } });
}
function signalOwned(signal) {
  for (const pid of [...owned].reverse()) {
    try { process.kill(pid, signal); forcedSignals++; } catch (error) { if (error.code !== 'ESRCH') shutdownPassed = false; }
  }
}
function inventory(pids = []) {
  const result = spawnSync(observer, [pids.join(',')], { env, encoding: 'utf8', timeout: 3000 });
  assert.equal(result.status, 0);
  const data = JSON.parse(result.stdout);
  assert.equal(data.readOnlyMetadata, true);
  assert.ok(data.metadataEntries > 0, 'Metadata unavailable; never request permission');
  return data;
}
function sample() {
  try {
    const data = inventory(processTree().map(row => row.pid).concat([...owned]));
    samples++;
    maxOwnedWindows = Math.max(maxOwnedWindows, data.ownedOnscreenWindows);
    maxCredentialWindows = Math.max(maxCredentialWindows, data.credentialUiWindows);
    if (data.ownedOnscreenWindows || data.credentialUiWindows) throw new Error('Unexpected UI');
  } catch {
    if (!violation) { violation = true; shutdownPassed = false; signalOwned('SIGTERM'); }
  }
}
async function waitForExit(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { sample(); if (!liveOwned().length) return true; await delay(50); }
  return liveOwned().length === 0;
}
try {
  assert.equal(process.platform, 'darwin');
  const executablePath = verifiedElectronExecutable();
  const fixture = path.join(root, 'src/__tests__/fixtures/electron-app');
  const source = readFileSync(path.join(fixture, 'main.js'), 'utf8');
  assert.ok(source.includes("hasSwitch('use-mock-keychain')") && source.includes("process.versions.electron !== '42.3.0'") && source.includes('show: false'));
  execFileSync('/Library/Developer/CommandLineTools/usr/bin/clang', ['-isysroot', '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk', '-framework', 'CoreGraphics', '-framework', 'CoreFoundation', '-std=c11', path.join(root, 'tools/qa/electron-dialog-observer.c'), '-o', observer],
    { env, stdio: 'ignore', timeout: 60000 });
  assert.equal(inventory().credentialUiWindows, 0, 'Existing credential UI: refuse launch');
  // This Mac needed 115 seconds for the explicit-binary fixture in the prior full run.
  // Keep observation active while allowing startup load; total probe remains bounded.
  stage = 'mock-fixture'; timer = setInterval(sample, 100);
  await bounded((async () => {
    launchSettled = false;
    launchPromise = _electron.launch({ executablePath, args: ['--use-mock-keychain', fixture], env, timeout: 120000 });
    launchPromise.then(() => { launchSettled = true; }, () => { launchSettled = true; });
    app = await launchPromise;
    owned.add(app.process().pid);
    if (shutdownStarted) { signalOwned('SIGKILL'); throw new Error('Probe already shutting down'); }
    stage = 'first-window';
    const page = await app.firstWindow({ timeout: 15000 });
    stage = 'renderer-marker';
    await page.waitForFunction(() => window.__bpTest === 'electron-ok', undefined, { timeout: 30000, polling: 100 });
    assert.equal(await page.evaluate(() => window.__bpTest), 'electron-ok');
    stage = 'fixture-safety-marker';
    assert.deepEqual(await app.evaluate(() => global.__bpFixtureSafety), { mockKeychain: true, hidden: true, electronVersion: '42.3.0' });
    stage = 'mock-round-trips';
    cryptoResult = await app.evaluate(async () => global.__bpCredentialProbe());
    assert.deepEqual(cryptoResult, { syncRoundTrip: true, asyncRoundTrip: true, threw: false });
    await delay(1000); sample(); assert.equal(violation, false); assert.ok(samples > 0);
    bodyPassed = true;
  })(), 180000);
} catch (error) {
  failureStage = stage; bodyPassed = false;
  // Only this credential-free fixture's exception descriptions; never launch argv or raw logs.
  failureDiagnostics = String(error?.message ?? '').split('\n')
    .filter((line, index) => index === 0 || line.includes('[err]'))
    .filter(line => !/Debugger listening|DevTools listening|For help, see|ws:\/\//.test(line))
    .filter(line => !line.includes('<launching>') && !line.includes('Call log:'))
    .slice(0, 12).map(line => line.replace(/\/[^\s:)]+/g, '<path>').slice(0, 240));
}
finally {
  stage = 'shutdown'; shutdownStarted = true;
  // Keep observation live through all shutdown paths. A timeout/fallback is a failed probe.
  try {
    processTree();
    if (app) {
      try { await bounded(app.close(), 15000); }
      catch { shutdownPassed = false; signalOwned('SIGTERM'); }
    } else if (liveOwned().length) { shutdownPassed = false; signalOwned('SIGTERM'); }
    if (!await waitForExit(2000)) { shutdownPassed = false; signalOwned('SIGKILL'); }
    if (!await waitForExit(2000)) shutdownPassed = false;
    if (launchPromise && !launchSettled) {
      try { await bounded(launchPromise.catch(() => {}), 5000); } catch { shutdownPassed = false; }
    }
    remaining = liveOwned().length;
    if (!launchSettled) shutdownPassed = false;
    await delay(250); sample();
  } catch { shutdownPassed = false; remaining = owned.size; signalOwned('SIGKILL'); }
  if (timer) clearInterval(timer);
  if (remaining === 0 && launchSettled) { try { rmSync(home, { recursive: true, force: true }); cleaned = true; } catch { shutdownPassed = false; } }
}
const passed = bodyPassed && shutdownPassed && cleaned && !violation && remaining === 0;
console.log(JSON.stringify({ passed, failureStage, failureDiagnostics, electronVersion: '42.3.0', mockKeychainRequired: true,
  probeBodyPassed: bodyPassed, syncMockRoundTrip: cryptoResult.syncRoundTrip === true,
  asyncMockRoundTrip: cryptoResult.asyncRoundTrip === true, mockApiThrew: cryptoResult.threw === true, observerSamples: samples, ownedOnscreenWindows: maxOwnedWindows,
  credentialUiWindows: maxCredentialWindows, observedCredentialDialog: maxCredentialWindows > 0,
  ownedElectronProcessesRemaining: remaining, forcedSignals, shutdownPassed, temporaryStateCleaned: cleaned,
  keychainActionsRequested: false, permissionsRequested: false }));
if (!passed) process.exitCode = 1;
