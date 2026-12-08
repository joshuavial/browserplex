// Dummy-only, opt-in QA. Creates two private temporary Git fixtures, loopback mock AMO servers,
// and test Node/git/tar processes. Uses installed web-ext@8.10.0; no real AMO, signing service,
// keychain, browser/profile, host/add-on install, global links or permissions. Deletes fixtures,
// mock artifacts and audit files and closes owned servers/process groups in finally blocks.
// Only booleans/counts are printed. No argv, ps dump, environment or credential values are logged.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const thisFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(thisFile), '..');
const wrapper = pathToFileURL(path.join(root, 'scripts/sign-firefox.mjs')).href;
const tool = path.join(root, 'tools/firefox-sign/node_modules/web-ext');
const baseEnv = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' };
function requireTrue(value) { if (!value) throw new Error('Dummy signing QA invariant failed'); }
function auditCalls(values, file) {
  const counts = { calls: 0, credentialInArgv: false };
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
    const original = cp[name];
    cp[name] = function(command, args, ...rest) {
      counts.calls++;
      const strings = [command, ...(Array.isArray(args) ? args : [])].map(String);
      counts.credentialInArgv ||= strings.some(arg => values.some(value => arg.includes(value)));
      writeFileSync(file, JSON.stringify(counts));
      requireTrue(!counts.credentialInArgv);
      return original.call(this, command, args, ...rest);
    };
  }
  writeFileSync(file, JSON.stringify(counts));
  syncBuiltinESMExports();
  return counts;
}

async function signerGuard() {
  // Preloaded only in the actual web-ext process. Deny non-loopback sockets before DNS/connect.
  const values = [process.env.WEB_EXT_API_KEY, process.env.WEB_EXT_API_SECRET];
  requireTrue(values.every(value => value?.startsWith('bp-test-')));
  const endpoint = new URL(process.argv[process.argv.indexOf('--amo-base-url') + 1]);
  requireTrue(endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1');
  const statsFile = new URL(import.meta.url).searchParams.get('audit');
  requireTrue(Boolean(statsFile));
  const stats = auditCalls(values, statsFile);
  stats.socketAttempts = 0;
  stats.nonLoopbackAttempts = 0;
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function(...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof options === 'object' ? options.host ?? options.hostname : args[1];
    const port = typeof options === 'object' ? options.port : options;
    stats.socketAttempts++;
    const allowed = host === '127.0.0.1' && String(port) === endpoint.port;
    if (!allowed) stats.nonLoopbackAttempts++;
    writeFileSync(statsFile, JSON.stringify(stats));
    requireTrue(allowed);
    return connect.apply(this, args);
  };
}

async function bridge() {
  const [fixture, origin, auditDir] = process.argv.slice(3);
  const values = [process.env.AMO_JWT_ISSUER, process.env.AMO_JWT_SECRET];
  requireTrue(values.every(value => value?.startsWith('bp-test-')));
  auditCalls(values, path.join(auditDir, 'bridge.json'));
  const spawn = cp.spawn;
  const signerPath = path.join(fixture, 'tools/firefox-sign/node_modules/web-ext/bin/web-ext.js');
  cp.spawn = function(command, args, options) {
    requireTrue(command === process.execPath && args[0] === signerPath && args[1] === 'sign');
    requireTrue(realpathSync(args[0]) === realpathSync(path.join(tool, 'bin/web-ext.js')));
    // Only test instrumentation differs: a socket/argv guard and supported loopback API option.
    const guard = new URL(import.meta.url);
    guard.searchParams.set('audit', path.join(auditDir, 'signer.json'));
    return spawn(command, ['--import', guard.href, ...args, '--amo-base-url', `${origin}/api/v5/`], options);
  };
  syncBuiltinESMExports();
  const { signFirefox } = await import(wrapper);
  process.exitCode = await signFirefox({ root: fixture });
}

function scanScopedPs(pid, values, observed) {
  // All-process discovery contains numbers only; command strings are read ONLY for the live subtree.
  const rows = cp.execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { env: baseEnv, encoding: 'utf8' })
    .trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const tree = rows.some(([p]) => p === pid) ? [pid] : [];
  for (let i = 0; i < tree.length; i++) for (const [p, parent] of rows) if (parent === tree[i]) tree.push(p);
  if (!tree.length) return;
  // A process may exit between inventory and read; ps still returns the remaining live rows.
  const result = cp.spawnSync('/bin/ps', ['-ww', '-p', tree.join(','), '-o', 'command='], { env: baseEnv, encoding: 'utf8' });
  requireTrue(result.status === 0 || result.status === 1);
  requireTrue(!result.error);
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  observed.samples++;
  observed.maxSubtree = Math.max(observed.maxSubtree, tree.length);
  observed.credentialInPs ||= values.some(value => output.includes(value));
  requireTrue(!observed.credentialInPs);
}

function fixtureFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    // The symlink points to the installed dependency, not fixture data; never traverse it.
    return entry.isSymbolicLink() ? [] : entry.isDirectory() ? fixtureFiles(file) : [file];
  });
}

async function runCase(mode, JSZip) {
  const fixture = mkdtempSync(path.join(tmpdir(), 'bp-sign-dependency-'));
  const issuer = `bp-test-issuer-${randomUUID()}`, secret = `bp-test-secret-${randomUUID()}`;
  const values = [issuer, secret];
  const observed = { samples: 0, maxSubtree: 0, credentialInPs: false };
  const requests = { upload: 0, validation: 0, submit: 0, approval: 0, download: 0, authenticated: 0 };
  const ID = 'bp-dummy@example.invalid';
  const uploadId = randomUUID();
  const zip = new JSZip();
  zip.file('MOCK-NOT-AMO-SIGNED.txt', 'Loopback QA artifact; no valid AMO signature');
  const mockArtifact = await zip.generateAsync({ type: 'nodebuffer' });
  let origin, server, child, childClosed = false, serverFailed = false;
  let bodyVerified = false, stdout = '', stderr = '';
  try {
    mkdirSync(path.join(fixture, 'firefox-ext'));
    mkdirSync(path.join(fixture, 'tools/firefox-sign'), { recursive: true });
    mkdirSync(path.join(fixture, 'audit'));
    writeFileSync(path.join(fixture, '.gitignore'), 'tools/\naudit/\ndist/\n');
    writeFileSync(path.join(fixture, 'firefox-ext/manifest.json'), JSON.stringify({
      manifest_version: 2, name: 'Synthetic signing QA', version: '0.1.0',
      browser_specific_settings: { gecko: { id: ID } }, background: { scripts: ['background.js'] },
    }));
    writeFileSync(path.join(fixture, 'firefox-ext/background.js'), '// synthetic committed source\n');
    symlinkSync(path.dirname(tool), path.join(fixture, 'tools/firefox-sign/node_modules'), 'dir');
    const git = (...args) => cp.execFileSync('/usr/bin/git', args, { cwd: fixture,
      env: { ...baseEnv, HOME: fixture, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'ignore' });
    git('init', '-q'); git('add', '.');
    git('-c', 'user.name=Synthetic QA', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', 'fixture');
    const commit = cp.execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: fixture, env: baseEnv, encoding: 'utf8' }).trim();
    server = createServer(async (req, res) => {
      try {
        requireTrue(req.headers.host === new URL(origin).host);
        const token = String(req.headers.authorization ?? '').replace(/^JWT /, '').split('.');
        requireTrue(token.length === 3);
        const expected = createHmac('sha256', secret).update(`${token[0]}.${token[1]}`).digest();
        const actual = Buffer.from(token[2], 'base64url');
        requireTrue(expected.length === actual.length && timingSafeEqual(expected, actual));
        requireTrue(JSON.parse(Buffer.from(token[1], 'base64url')).iss === issuer);
        requests.authenticated++;
        // Hold requests briefly so the scoped process observer necessarily sees the real signer.
        await delay(150);
        const route = decodeURIComponent(req.url);
        const json = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
        if (req.method === 'POST' && route === '/api/v5/addons/upload/') {
          requests.upload++;
          const chunks = []; let size = 0;
          for await (const chunk of req) { size += chunk.length; requireTrue(size < 2_000_000); chunks.push(chunk); }
          const body = Buffer.concat(chunks);
          requireTrue(!values.some(value => body.includes(Buffer.from(value))));
          const form = await new Request(`${origin}${route}`, { method: 'POST', headers: req.headers, body }).formData();
          requireTrue(form.get('channel') === 'unlisted');
          const source = await JSZip.loadAsync(await form.get('upload').arrayBuffer());
          requireTrue(await source.file('background.js').async('string') === '// synthetic committed source\n');
          requireTrue(JSON.parse(await source.file('manifest.json').async('string')).browser_specific_settings.gecko.id === ID);
          bodyVerified = true;
          // Echo dummy values into a real web-ext failure response; wrapper must discard its diagnostics.
          return mode === 'failure' ? json({ error: `${issuer} ${secret}` }, 400) : json({ uuid: uploadId });
        }
        if (req.method === 'GET' && route === `/api/v5/addons/upload/${uploadId}/`) {
          requests.validation++; return json({ processed: true, valid: true, uuid: uploadId });
        }
        if (req.method === 'PUT' && route === `/api/v5/addons/addon/${ID}/`) {
          requests.submit++; for await (const _ of req) { /* consume synthetic submission metadata */ }
          return json({ guid: ID, version: { id: 1, edit_url: `${origin}/edit` } });
        }
        if (req.method === 'GET' && route === `/api/v5/addons/addon/${ID}/versions/1/`) {
          requests.approval++; return json({ file: { status: 'public', url: `${origin}/mock.xpi` } });
        }
        if (req.method === 'GET' && route === '/mock.xpi') {
          requests.download++; res.writeHead(200, { 'Content-Type': 'application/x-xpinstall' }); return res.end(mockArtifact);
        }
        throw new Error('Unexpected mock route');
      } catch {
        serverFailed = true; res.writeHead(500); res.end('Mock invariant failed');
      }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    origin = `http://127.0.0.1:${server.address().port}`;
    child = cp.spawn(process.execPath, [thisFile, '--bridge', fixture, origin, path.join(fixture, 'audit')], {
      env: { ...baseEnv, HOME: fixture, TMPDIR: fixture, AMO_JWT_ISSUER: issuer, AMO_JWT_SECRET: secret },
      detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 65536) child.kill('SIGTERM'); });
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 65536) child.kill('SIGTERM'); });
    const finished = new Promise((resolve, reject) => {
      child.once('error', reject); child.once('close', (code) => { childClosed = true; resolve(code); });
    });
    const timeout = setTimeout(() => { if (!childClosed) process.kill(-child.pid, 'SIGKILL'); }, 120000);
    let code;
    try {
      while (!childClosed) { scanScopedPs(child.pid, values, observed); await delay(25); }
      code = await finished;
    } finally { clearTimeout(timeout); }
    requireTrue(code === (mode === 'success' ? 0 : 1));
    requireTrue(!serverFailed && bodyVerified && requests.upload === 1);
    requireTrue(requests.authenticated === (mode === 'success' ? 5 : 1));
    requireTrue(observed.samples > 0 && observed.maxSubtree >= 2 && !observed.credentialInPs);
    requireTrue(!values.some(value => stdout.includes(value) || stderr.includes(value)));
    const bridgeStats = JSON.parse(readFileSync(path.join(fixture, 'audit/bridge.json')));
    const signerStats = JSON.parse(readFileSync(path.join(fixture, 'audit/signer.json')));
    requireTrue(bridgeStats.calls >= 4 && !bridgeStats.credentialInArgv && !signerStats.credentialInArgv);
    requireTrue(signerStats.socketAttempts > 0 && signerStats.nonLoopbackAttempts === 0);
    const output = path.join(fixture, 'dist/firefox-signed', commit, 'mock.xpi');
    if (mode === 'success') {
      requireTrue(readFileSync(output).equals(mockArtifact));
      requireTrue(requests.validation === 1 && requests.submit === 1 && requests.approval === 1 && requests.download === 1);
    } else requireTrue(requests.validation + requests.submit + requests.approval + requests.download === 0);
    for (const file of fixtureFiles(fixture)) requireTrue(!values.some(value => readFileSync(file).includes(Buffer.from(value))));
    requireTrue(!readdirSync(fixture).some(name => name.startsWith('bp-firefox-sign-')));
    return { mode, installedWebExt: true, wrapperExit: code, mockSourceArchiveVerified: bodyVerified,
      requests, argvCallsChecked: bridgeStats.calls + signerStats.calls, credentialInArgv: false,
      ps: observed, nonLoopbackAttempts: 0, credentialInOutputOrFiles: false,
      mockDownloadVerified: mode === 'success', realAmoSignatureVerified: false };
  } catch {
    console.error(JSON.stringify({ qaFailed: true, mode, requests, observed, serverFailed, bodyVerified, childClosed }));
    throw new Error('Dummy signing QA failed');
  } finally {
    if (child && !childClosed) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    rmSync(fixture, { recursive: true, force: true });
  }
}

try {
  if (process.argv[2] === '--bridge') await bridge();
  else if (path.resolve(process.argv[1] ?? '') !== thisFile) await signerGuard();
  else {
    requireTrue(JSON.parse(readFileSync(path.join(tool, 'package.json'))).version === '8.10.0');
    const require = createRequire(path.join(tool, 'package.json'));
    const JSZip = require('jszip');
    const results = [];
    for (const mode of ['success', 'failure']) results.push(await runCase(mode, JSZip));
    console.log(JSON.stringify({ passed: true, results }, null, 2));
  }
} catch {
  console.error('Dummy signing dependency QA failed; diagnostics suppressed.');
  process.exitCode = 1;
  if (path.resolve(process.argv[1] ?? '') !== thisFile) process.exit(1);
}
