// Minimal Electron main process for the browserplex electron-session test fixture.
const { app, BrowserWindow, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Fail closed before creating a context; tests must supply the mock switch at process launch.
if (process.platform === 'darwin' && (process.versions.electron !== '42.3.0' || !app.commandLine.hasSwitch('use-mock-keychain'))) {
  app.exit(1);
  throw new Error('Electron test fixture requires the mock keychain backend');
}

// Each test app owns throwaway profile data and cannot show a window or take focus.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-electron-fixture-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }));

function createWindow() {
  const win = new BrowserWindow({
    width: 400,
    height: 300,
    show: false,
    webPreferences: { contextIsolation: true },
  });
  global.__bpFixtureSafety = { mockKeychain: app.commandLine.hasSwitch('use-mock-keychain'),
    hidden: !win.isVisible(), electronVersion: process.versions.electron };
  global.__bpCredentialProbe = async () => {
    if (!app.commandLine.hasSwitch('use-mock-keychain') || process.versions.electron !== '42.3.0') {
      throw new Error('Unverified credential test backend');
    }
    const result = { syncRoundTrip: false, asyncRoundTrip: false, threw: false };
    try {
      const sample = 'synthetic-electron-fixture-only';
      result.syncRoundTrip = safeStorage.decryptString(safeStorage.encryptString(sample)) === sample;
      const asyncResult = await safeStorage.decryptStringAsync(await safeStorage.encryptStringAsync(sample));
      result.asyncRoundTrip = asyncResult.result === sample;
    } catch { result.threw = true; }
    return result;
  };
  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
