// No-browser safety regressions: creates only owned temp files and Node children.
// Existing compiled daemon client is required. No Firefox, daemon/reaper, credentials,
// keychain, permissions, signing or network listener. Removes the owned fixtures afterward.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ownedCliGuardSource } from './qa-firefox-upload.mjs';

const qaUrl = new URL('./qa-firefox-upload.mjs', import.meta.url).href;
const clientUrl = new URL('../dist/daemon/client.js', import.meta.url).href;

for (const scenario of ['inert-import', 'unavailable-bridge']) {
  test('owned upload QA safety: ' + scenario, () => {
    const root = mkdtempSync(path.join(tmpdir(), 'bp-upload-safety-'));
    try {
      const guard = path.join(root, 'guard.mjs');
      writeFileSync(guard, ownedCliGuardSource(clientUrl));
      const code = scenario === 'inert-import'
        ? `await import(${JSON.stringify(qaUrl)}); console.log('inert');`
        : `import assert from 'node:assert/strict';
           const { DaemonClient } = await import(${JSON.stringify(clientUrl)});
           DaemonClient.prototype.spawnDaemon = async function () { throw new Error('Forbidden daemon spawn'); };
           await import(${JSON.stringify(pathToFileURL(guard).href)});
           await assert.rejects(new DaemonClient().connect(), /Owned QA bridge unavailable/);
           console.log('refused-without-daemon');`;
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
        encoding: 'utf8', timeout: 5000,
        env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, BROWSERPLEX_DIR: path.join(root, 'runtime'),
          FIREFOX_BIN: path.join(root, 'no-browser'), BROWSERPLEX_REAP_IDLE_MS: '0',
          AI_TASK: 'browserplex-v6w: no-browser QA boundary regression', AI_TASK_PRIORITY: 'high' },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, scenario === 'inert-import' ? 'inert\n' : 'refused-without-daemon\n');
      assert.deepEqual(readdirSync(root), ['guard.mjs']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
