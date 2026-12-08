// Minimal Electron main process for the browserplex electron-session test fixture.
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');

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
  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
