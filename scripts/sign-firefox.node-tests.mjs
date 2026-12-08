// Synthetic offline checks only. Creates temporary Git repositories and fake signers, then
// deletes them. No AMO/network, browser, real credentials, keychain, permissions or global changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WEB_EXT_VERSION } from './sign-firefox.mjs';

const moduleUrl = new URL('./sign-firefox.mjs', import.meta.url).href;
const fake = `import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
const args = process.argv.slice(2);
const key = process.env.WEB_EXT_API_KEY, secret = process.env.WEB_EXT_API_SECRET;
assert.ok(key && secret);
assert.ok(!args.some(a => a.includes(key) || a.includes(secret)));
assert.equal(process.env.AMO_JWT_SECRET, undefined);
assert.equal(process.env.NODE_OPTIONS, undefined);
assert.equal(process.env.WEB_EXT_API_PROXY, undefined);
assert.equal(process.env.WEB_EXT_CONFIG, undefined);
assert.equal(process.env.WEB_EXT_VERBOSE, 'false');
assert.ok(args.includes('--no-config-discovery') && args.includes('--no-input'));
assert.equal(args[args.indexOf('--channel') + 1], 'unlisted');
const source = args[args.indexOf('--source-dir') + 1];
assert.equal(fs.readFileSync(path.join(source, 'background.js'), 'utf8'), 'committed source');
const artifacts = args[args.indexOf('--artifacts-dir') + 1];
fs.writeFileSync(path.join(process.cwd(), 'observed'), 'fake ran');
// Deliberately hostile diagnostics must never reach the caller or a log file.
console.log(key, secret); console.error(secret, key);
MODE
`;

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

for (const mode of ['success', 'failure', 'signal', 'missing-artifact', 'credential-artifact', 'dirty', 'untracked', 'wrong-version', 'missing-credentials', 'web-ext-env']) {
  test(`signing boundary: ${mode}`, () => {
    const root = mkdtempSync(path.join(tmpdir(), 'bp-sign-test-'));
    const issuer = `synthetic-issuer-${randomUUID()}`;
    const secret = `synthetic-secret-${randomUUID()}`;
    try {
      const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: root, stdio: 'ignore',
        env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' } });
      mkdirSync(path.join(root, 'firefox-ext'));
      mkdirSync(path.join(root, 'tools/firefox-sign/node_modules/web-ext/bin'), { recursive: true });
      writeFileSync(path.join(root, '.gitignore'), 'tools/firefox-sign/node_modules/\ndist/\n');
      writeFileSync(path.join(root, 'firefox-ext/background.js'), 'committed source');
      writeFileSync(path.join(root, 'firefox-ext/manifest.json'), '{}');
      const tool = path.join(root, 'tools/firefox-sign/node_modules/web-ext');
      writeFileSync(path.join(tool, 'package.json'), JSON.stringify({ type: 'module', version: mode === 'wrong-version' ? '0.0.0' : WEB_EXT_VERSION }));
      let action = "fs.writeFileSync(path.join(artifacts, 'signed.xpi'), 'fake signed XPI');";
      if (mode === 'failure') action = 'process.exit(1);';
      if (mode === 'signal') action = "process.kill(process.pid, 'SIGTERM');";
      if (mode === 'missing-artifact') action = '';
      if (mode === 'credential-artifact') action = "fs.writeFileSync(path.join(artifacts, 'signed.xpi'), secret);";
      writeFileSync(path.join(tool, 'bin/web-ext.js'), fake.replace('MODE', action));
      git('init', '-q'); git('add', '.');
      git('-c', 'user.name=Synthetic Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
      if (mode === 'dirty') writeFileSync(path.join(root, 'firefox-ext/background.js'), 'dirty source');
      if (mode === 'untracked') writeFileSync(path.join(root, 'firefox-ext/injected.js'), 'untracked');
      // An old unsigned XPI must not become the signing input.
      mkdirSync(path.join(root, 'dist'));
      writeFileSync(path.join(root, 'dist/browserplex-firefox.xpi'), 'old unsigned artifact');
      const env = { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root,
        WEB_EXT_VERBOSE: 'true', WEB_EXT_API_PROXY: 'https://not-used.invalid', WEB_EXT_CONFIG: 'not-used.js' };
      if (mode === 'web-ext-env') Object.assign(env, { WEB_EXT_API_KEY: issuer, WEB_EXT_API_SECRET: secret });
      else if (mode !== 'missing-credentials') Object.assign(env, { AMO_JWT_ISSUER: issuer, AMO_JWT_SECRET: secret });
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval',
        `const { signFirefox } = await import(${JSON.stringify(moduleUrl)}); process.exitCode = await signFirefox({ root: process.argv[1] });`, root],
      { env, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.error, undefined);
      assert.equal(result.status, ['success', 'web-ext-env'].includes(mode) ? 0 : 1);
      for (const output of [result.stdout, result.stderr]) {
        assert.ok(!output.includes(issuer) && !output.includes(secret), 'credentials leaked in output');
      }
      const files = walk(root);
      assert.ok(!readdirSync(root).some(name => name.startsWith('bp-firefox-sign-')), 'scratch not removed');
      for (const file of files) {
        const data = readFileSync(file);
        assert.ok(!data.includes(Buffer.from(issuer)) && !data.includes(Buffer.from(secret)), 'credentials persisted');
      }
      const signed = path.join(root, 'dist/firefox-signed');
      assert.equal(existsSync(signed), ['success', 'web-ext-env'].includes(mode));
      assert.equal(readFileSync(path.join(root, 'dist/browserplex-firefox.xpi'), 'utf8'), 'old unsigned artifact');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

// Actual Node entry resolution: aliases point only to the wrapper; no credentials are supplied,
// so direct runs must fail before git/tool/network access. Remove only these temporary aliases.
for (const mode of ['normal-path', 'file-symlink', 'directory-symlink', 'preserved-file-symlink', 'alias-options', 'module-import']) {
  test(`signing entrypoint: ${mode}`, () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'bp-sign-entry-test-'));
    try {
      const script = fileURLToPath(moduleUrl);
      const fileAlias = path.join(scratch, 'entry.mjs');
      const dirAlias = path.join(scratch, 'scripts');
      symlinkSync(script, fileAlias, 'file');
      symlinkSync(path.dirname(script), dirAlias, 'dir');
      let args = [mode === 'normal-path' ? script : fileAlias];
      if (mode === 'directory-symlink') args = [path.join(dirAlias, path.basename(script))];
      if (mode === 'preserved-file-symlink') args.unshift('--preserve-symlinks-main');
      if (mode === 'alias-options') args.push('--verbose');
      if (mode === 'module-import') args = ['--input-type=module', '--eval',
        `await import(${JSON.stringify(moduleUrl)}); process.stdout.write('import-only\\n');`,
        path.join(scratch, 'nonexistent-entry')];
      const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10000,
        env: { PATH: '/usr/bin:/bin', HOME: scratch, TMPDIR: scratch } });
      assert.equal(result.error, undefined);
      assert.equal(result.status, mode === 'module-import' ? 0 : 1);
      assert.equal(result.stdout, mode === 'module-import' ? 'import-only\n' : '');
      assert.equal(result.stderr, mode === 'module-import' ? '' : mode === 'alias-options'
        ? 'Firefox signing accepts no command-line options.\n'
        : 'Firefox signing failed; signer diagnostics suppressed to protect credentials.\n');
      assert.deepEqual(readdirSync(scratch).sort(), ['entry.mjs', 'scripts']);
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });
}
