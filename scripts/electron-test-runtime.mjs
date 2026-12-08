// Read-only exact-distribution preflight. Never calls Electron's installing resolver or launches it.
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
const require = createRequire(import.meta.url);
export function verifiedElectronExecutable() {
  if (process.env.ELECTRON_OVERRIDE_DIST_PATH) throw new Error('Electron test distribution overrides are refused');
  const directory = path.dirname(require.resolve('electron/package.json'));
  if (JSON.parse(readFileSync(path.join(directory, 'package.json'))).version !== '42.3.0' ||
      readFileSync(path.join(directory, 'dist/version'), 'utf8').trim() !== '42.3.0') {
    throw new Error('Electron test distribution must already be 42.3.0');
  }
  const relative = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron'
    : process.platform === 'win32' ? 'electron.exe' : 'electron';
  if (readFileSync(path.join(directory, 'path.txt'), 'utf8').trim() !== relative) {
    throw new Error('Unexpected Electron test executable binding');
  }
  const dist = realpathSync(path.join(directory, 'dist'));
  const executable = realpathSync(path.join(dist, relative));
  if (!executable.startsWith(dist + path.sep)) throw new Error('Electron test executable escapes its verified distribution');
  accessSync(executable, constants.X_OK);
  return executable;
}
