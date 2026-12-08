// Later authorized signing only: creates private temporary source/artifacts, contacts AMO,
// and copies signed XPI(s) to dist/firefox-signed/<commit>. Removes temporary files on exit.
// No browser, installation, keychain access, global tools, or permission changes.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WEB_EXT_VERSION = '8.10.0';
const modulePath = realpathSync(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(path.dirname(modulePath), '..');
const diagnostic = 'Firefox signing failed; signer diagnostics suppressed to protect credentials.';

export async function signFirefox({ root = projectRoot } = {}) {
  const apiKey = process.env.AMO_JWT_ISSUER || process.env.WEB_EXT_API_KEY;
  const apiSecret = process.env.AMO_JWT_SECRET || process.env.WEB_EXT_API_SECRET;
  // Do not pass credentials to git, tar, or other preparation commands.
  for (const key of ['AMO_JWT_ISSUER', 'AMO_JWT_SECRET', 'WEB_EXT_API_KEY', 'WEB_EXT_API_SECRET']) {
    delete process.env[key];
  }
  let scratch;
  try {
    if (!apiKey || !apiSecret) throw new Error();
    const baseEnv = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' };
    const git = (...args) => execFileSync('/usr/bin/git', args, {
      cwd: root, env: baseEnv, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
    });
    if (git('status', '--porcelain', '--untracked-files=normal').length) throw new Error();
    const commit = git('rev-parse', '--verify', 'HEAD^{commit}').toString().trim();
    const toolRoot = path.join(root, 'tools/firefox-sign/node_modules/web-ext');
    if (JSON.parse(readFileSync(path.join(toolRoot, 'package.json'), 'utf8')).version !== WEB_EXT_VERSION) {
      throw new Error();
    }
    const signer = path.join(toolRoot, 'bin/web-ext.js');
    scratch = mkdtempSync(path.join(tmpdir(), 'bp-firefox-sign-'));
    const source = path.join(scratch, 'firefox-ext');
    const artifacts = path.join(scratch, 'artifacts');
    mkdirSync(artifacts, { mode: 0o700 });
    // Read only the committed extension tree, never the existing unsigned XPI or working files.
    const archive = git('archive', '--format=tar', commit, 'firefox-ext');
    execFileSync('/usr/bin/tar', ['-xf', '-', '-C', scratch], {
      input: archive, env: baseEnv, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [signer, 'sign', '--source-dir', source,
        '--artifacts-dir', artifacts, '--channel', 'unlisted', '--no-config-discovery', '--no-input'], {
        cwd: scratch,
        env: { ...baseEnv, HOME: scratch, TMPDIR: scratch, WEB_EXT_API_KEY: apiKey,
          WEB_EXT_API_SECRET: apiSecret, WEB_EXT_VERBOSE: 'false', NO_UPDATE_NOTIFIER: '1' },
        // Never capture, forward, persist or interpolate upstream diagnostics, even on failure.
        stdio: 'ignore',
      });
      child.once('error', reject);
      child.once('exit', (exitCode) => resolve(exitCode));
    });
    if (code !== 0) throw new Error();
    const names = readdirSync(artifacts).filter((name) => /^[a-zA-Z0-9_.-]+\.xpi$/.test(name));
    if (!names.length) throw new Error();
    const files = names.map((name) => {
      const data = readFileSync(path.join(artifacts, name));
      if (name.includes(apiKey) || name.includes(apiSecret) || data.includes(Buffer.from(apiKey)) ||
          data.includes(Buffer.from(apiSecret))) throw new Error();
      return { name, data };
    });
    const destination = path.join(root, 'dist/firefox-signed', commit);
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    for (const { name, data } of files) writeFileSync(path.join(destination, name), data, { flag: 'wx', mode: 0o600 });
    process.stdout.write('Firefox signed artifacts saved for the committed source snapshot.\n');
    return 0;
  } catch {
    process.stderr.write(`${diagnostic}\n`);
    return 1;
  } finally {
    try {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    } catch {
      process.stderr.write(`${diagnostic}\n`);
      return 1;
    }
  }
}

// Node normally canonicalizes module URLs, while argv may retain /tmp or another symlink.
// Canonicalize both sides; non-file argv from an importing eval/runner is not this entrypoint.
let isMain = false;
try { isMain = Boolean(process.argv[1] && realpathSync(process.argv[1]) === modulePath); } catch {}
if (isMain) {
  // No pass-through flags: verbose/config/proxy/endpoint overrides are intentionally unavailable.
  if (process.argv.length !== 2) {
    process.stderr.write('Firefox signing accepts no command-line options.\n');
    process.exitCode = 1;
  } else {
    process.exitCode = await signFirefox();
  }
}
