// Full local QA: builds only this worktree's dist, runs npm test plus both signing suites.
// Creates a private temporary HOME/BROWSERPLEX_DIR/TMPDIR/npm cache, ephemeral headless Chromium
// contexts and hidden Electron fixtures with throwaway profiles. Never uses the real Firefox
// profile, global bp/main dist, AMO, keys, keychain, permissions, installs or releases.
// Requires existing root dev dependencies/browser binaries and the optional pinned signing tool.
// Removes its temporary home on completion and stops only its owned command process group on
// timeout/failure. Each command has a 14-minute ceiling; failures stop the gate immediately.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(path.join(tmpdir(), 'bp-repository-qa-'));
const nodeDir = path.dirname(process.execPath);
const npm = path.resolve(nodeDir, '../lib/node_modules/npm/bin/npm-cli.js');
const cache = process.platform === 'darwin' ? path.join(homedir(), 'Library/Caches/ms-playwright')
  : path.join(homedir(), '.cache/ms-playwright');
// Do not forward the operator's environment or credential variables to test apps/processes.
const env = { PATH: `${nodeDir}:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin`, HOME: home,
  TMPDIR: home, BROWSERPLEX_DIR: path.join(home, 'browserplex'), PLAYWRIGHT_BROWSERS_PATH: cache,
  LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', NODE_ENV: 'test',
  AI_TASK: 'browserplex-76z.2: isolated full repository and dummy signing QA' };
let active;
function stopOwned() { if (active) { try { process.kill(-active.pid, 'SIGKILL'); } catch {} } }
const onSignal = () => { stopOwned(); process.exitCode = 1; };
process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal);
try {
  for (const args of [['run', 'build'], ...(process.platform === 'darwin' ? [['run', 'test:electron:isolation']] : []), ['test'], ['run', 'test:signing'], ['run', 'test:signing:dependency']]) {
    console.log(`QA command: npm ${args.join(' ')}`);
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [npm, ...args], { cwd: root, env, stdio: 'inherit', detached: true });
      active = child;
      const timer = setTimeout(() => { stopOwned(); }, 14 * 60 * 1000);
      child.once('error', () => { clearTimeout(timer); active = undefined; reject(new Error('QA command could not start')); });
      child.once('close', code => {
        clearTimeout(timer); active = undefined;
        code === 0 ? resolve() : reject(new Error('QA command failed or exceeded its 14-minute ceiling'));
      });
    });
  }
  console.log('Full local QA passed');
} catch (error) {
  console.error(error.message); process.exitCode = 1;
} finally {
  stopOwned(); rmSync(home, { recursive: true, force: true });
  process.removeListener('SIGTERM', onSignal); process.removeListener('SIGINT', onSignal);
}
