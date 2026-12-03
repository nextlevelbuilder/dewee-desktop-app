// Electron (Chromium) fixture for the Computer Use P0 spike. Same JSON-lines
// protocol as the Win32 fixture: events on stdout, commands on stdin.
// Usage: electron <this dir> --label A --x 100 --y 100
'use strict';
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt;
}
const label = arg('--label', 'A');
const x = Number.parseInt(arg('--x', '100'), 10);
const y = Number.parseInt(arg('--y', '100'), 10);

// Microseconds since 1601-01-01, the same epoch as the Rust spike's now_us().
const EPOCH_DIFF_US = 11644473600000000;
function nowUs() {
  return Math.round((performance.timeOrigin + performance.now()) * 1000) + EPOCH_DIFF_US;
}
function emit(obj) {
  process.stdout.write(`${JSON.stringify({ ...obj, label, ts: nowUs() })}\n`);
}

// The accessibility tree must exist before any UIA client asks for it; the
// spike does not rely on Chromium's lazy activation heuristics.
app.commandLine.appendSwitch('force-renderer-accessibility');
// Software rendering keeps memory low on a loaded machine and makes PrintWindow
// capture deterministic.
app.disableHardwareAcceleration();

let win = null;

async function state() {
  const s = await win.webContents.executeJavaScript('window.__fixtureState()');
  emit({ ev: 'state', ...s, enabled: win.isEnabled(), exstyle: null });
}

async function command(line) {
  const cmd = line.trim();
  try {
    if (cmd === 'state') await state();
    else if (cmd === 'recreate_edit') {
      await win.webContents.executeJavaScript('window.__fixtureRecreate()');
      emit({ ev: 'recreated', edit_hwnd: 0 });
    } else if (cmd === 'open_modal') {
      await win.webContents.executeJavaScript('window.__fixtureModal(true)');
      emit({ ev: 'modal_open' });
    } else if (cmd === 'close_modal') {
      await win.webContents.executeJavaScript('window.__fixtureModal(false)');
      emit({ ev: 'modal_closed' });
    } else if (cmd === 'quit') app.quit();
  } catch (e) {
    emit({ ev: 'error', what: cmd, err: String(e) });
  }
}

app.whenReady().then(async () => {
  win = new BrowserWindow({
    x, y, width: 440, height: 230, show: false, skipTaskbar: true, resizable: false,
    title: `CuP0Fixture Electron ${label}`,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true },
  });
  win.on('page-title-updated', (e) => e.preventDefault());
  win.on('focus', () => emit({ ev: 'activate' }));
  ipcMain.on('fixture-event', (_e, ev) => emit(ev));
  await win.loadFile(path.join(__dirname, 'index.html'));
  win.showInactive();
  const handle = win.getNativeWindowHandle();
  const hwnd = handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : handle.readUInt32LE(0);
  emit({ ev: 'ready', pid: process.pid, hwnd, edit_hwnd: 0, dpi: null, toolkit: 'electron', electron: process.versions.electron, chrome: process.versions.chrome });

  // Electron's process.stdin is not wired to the inherited pipe on Windows; read fd 0 directly.
  const rl = readline.createInterface({ input: fs.createReadStream(null, { fd: 0 }) });
  rl.on('line', (line) => { command(line); });
  rl.on('close', () => {
    // stdin closed: the supervisor is gone. Leave, as the Win32 fixture does.
    app.quit();
    setTimeout(() => process.exit(0), 2000).unref();
  });
});

app.on('window-all-closed', () => app.quit());
