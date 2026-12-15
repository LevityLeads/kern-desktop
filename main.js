const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  shell,
  nativeImage,
  ipcMain,
  dialog,
  globalShortcut,
  powerMonitor,
  powerSaveBlocker,
  Notification,
  clipboard,
  net,
  screen,
  session,
} = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { createDesktopRecorder } = require('./recorder/desktop-recorder');
const { withRecordingDot } = require('./recorder/tray-icon');
const {
  availableBrowsers,
  launchBrowser,
  parseOpenRequest,
  isTrustedOrigin,
  isOutlookWebUrl,
} = require('./browsers');
const { attachEditMenu } = require('./edit-menu');
const { setupAutoUpdater } = require('./updater');

// ------------------------------------------------------------------
// Kern host resolution.
//
// The host is DELIBERATELY not hardcoded. This repo is public so that
// electron-updater can read releases anonymously, and the Kern server
// returns a flat 404 to any request arriving on a non-canonical
// hostname specifically so that hostname is not discoverable. Baking
// it into source here would hand back exactly what that protects.
//
// Resolution order:
//   1. KERN_URL environment variable (dev / power use)
//   2. `kernUrl` persisted in settings.json under userData
//   3. nothing, in which case the first-run setup window asks for it
//
// v1.0.2 and earlier hardcoded https://kern-interface.vercel.app,
// which now 404s. Any such value found in settings is discarded.
// ------------------------------------------------------------------
const DEAD_HOSTS = new Set(['kern-interface.vercel.app']);

/**
 * Coerce user input into a bare origin (scheme + host + optional port).
 * Accepts "example.com", "example.com/", "https://example.com/foo".
 * Returns null if it cannot be made into a sane https origin.
 */
function normaliseKernUrl(input) {
  if (!input || typeof input !== 'string') return null;
  let raw = input.trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes('.')) {
    // Allow bare loopback for local development, reject everything else.
    const isLoopback = host === 'localhost' || host === '127.0.0.1';
    if (!isLoopback) return null;
  }
  if (DEAD_HOSTS.has(host)) return null;

  const isLoopback = host === 'localhost' || host === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !isLoopback) return null;

  return parsed.port ? `${parsed.protocol}//${host}:${parsed.port}` : `${parsed.protocol}//${host}`;
}

/** Current Kern origin, or null when the app is not configured yet. */
let kernUrl = null;

// ------------------------------------------------------------------
// External links open in Kern Chrome (the profile Kern also drives), then
// plain Google Chrome, then the OS default (shell.openExternal), each step
// taken only when the one before is missing or fails to launch. Browser
// discovery lives in browsers.js.
// ------------------------------------------------------------------
function openExternalUrl(url) {
  const fallback = () => shell.openExternal(url);
  // Outlook web links open in Edge as an app window (see browsers.js for why
  // the Outlook app itself cannot take them).
  if (isOutlookWebUrl(url) && launchBrowser('edge', url, fallback, { appWindow: true })) return;
  const chrome = () => {
    if (!launchBrowser('chrome', url, fallback)) fallback();
  };
  if (!launchBrowser('kern', url, chrome)) chrome();
}

// ------------------------------------------------------------------
// Simple JSON store (avoids ESM issues with electron-store v8+)
// ------------------------------------------------------------------
class JsonStore {
  constructor(defaults = {}) {
    this._path = path.join(app.getPath('userData'), 'settings.json');
    this._defaults = defaults;
    this._data = { ...defaults };
    try {
      const raw = fs.readFileSync(this._path, 'utf8');
      this._data = { ...defaults, ...JSON.parse(raw) };
    } catch {
      // File doesn't exist yet, use defaults
    }
  }

  get(key) {
    return key ? this._data[key] : this._data;
  }

  set(key, value) {
    this._data[key] = value;
    try {
      fs.writeFileSync(this._path, JSON.stringify(this._data, null, 2));
    } catch (err) {
      console.error('Failed to persist settings:', err);
    }
  }
}

const store = new JsonStore({
  windowBounds: { x: undefined, y: undefined, width: 1200, height: 800 },
  windowMaximized: false,
  kernUrl: null,
});

let mainWindow = null;
let setupWindow = null;
let tray = null;
let recorder = null;
let updater = null;
let quitFinalising = false;
let trayIcons = null;

function recordingIsActive() {
  return recorder ? recorder.isActive() : false;
}

function recordingsRoot() {
  return path.join(app.getPath('documents'), 'Kern Recordings');
}

function bundledHelperPath() {
  const executable = 'Kern.Recorder.Helper.exe';
  return app.isPackaged
    ? path.join(process.resourcesPath, 'recorder-helper', executable)
    : path.join(__dirname, 'native', 'Kern.Recorder.Helper', 'publish', 'win-x64', executable);
}

function showRecorder() {
  recorder?.show();
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (kernUrl) createWindow();
    else createSetupWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Opens a Kern page (a call's summary thread) in the main Kern window. Only same-origin https
// URLs are accepted; anything else is refused rather than opened.
function openKernUrl(url) {
  let target;
  try { target = new URL(url); } catch { throw new Error('That summary link is invalid.'); }
  if (!kernUrl || target.origin !== new URL(kernUrl).origin) throw new Error('That summary is not on your Kern site.');
  focusMainWindow();
  mainWindow?.loadURL(target.href);
}

/**
 * Resolve the Kern origin from env, then persisted settings.
 * Silently drops a persisted value that is no longer usable (e.g. the
 * old hardcoded vercel.app host carried over from v1.0.2).
 */
function resolveKernUrl() {
  const fromEnv = normaliseKernUrl(process.env.KERN_URL);
  if (fromEnv) return fromEnv;

  const stored = store.get('kernUrl');
  const fromStore = normaliseKernUrl(stored);
  if (stored && !fromStore) store.set('kernUrl', null);
  return fromStore;
}

// ------------------------------------------------------------------
// Platform-specific window material config.
//
// Windows: DO NOT use `transparent: true`. It silently breaks
// `-webkit-app-region: drag` (Electron #32502, closed wontfix) and
// fights `backgroundMaterial` acrylic (#39959). You get a window you
// can resize but not drag. The correct way to get Win11 acrylic is
// `transparent: false` + `backgroundColor: '#00000000'` +
// `backgroundMaterial: 'acrylic'`, which keeps drag regions working.
// Acrylic is only safe on Windows 11 (build >= 22000); on Win10 it
// artifacts (white->black), so fall back to a solid background there.
//
// macOS: vibrancy DOES need `transparent: true`, so keep it there.
// ------------------------------------------------------------------
function getMaterialOptions() {
  if (process.platform === 'darwin') {
    return {
      transparent: true,
      backgroundColor: '#00000000',
      vibrancy: 'under-window',
    };
  }

  if (process.platform === 'win32') {
    const build = parseInt((os.release() || '').split('.')[2], 10) || 0;
    const isWin11 = build >= 22000;
    return isWin11
      ? {
          transparent: false,
          backgroundColor: '#00000000',
          backgroundMaterial: 'acrylic',
        }
      : {
          // Win10: acrylic is broken, use an opaque dark background.
          transparent: false,
          backgroundColor: '#0a0614',
        };
  }

  // Linux / other
  return {
    transparent: false,
    backgroundColor: '#0a0614',
  };
}

// Windows attributes toast notifications to this id. It matches the installer's appId, so the
// call prompt and update toasts show as "Kern" with the app icon. Must run before any Notification.
if (process.platform === 'win32') app.setAppUserModelId('com.levityleads.kern');

// ------------------------------------------------------------------
// Single instance lock
// ------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const target = mainWindow || setupWindow;
    if (target) {
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    }
  });

  app.whenReady().then(() => {
    kernUrl = resolveKernUrl();
    if (kernUrl) {
      createWindow();
    } else {
      createSetupWindow();
    }
    setupRecorder();
    createTray();
    updater = setupAutoUpdater({
      autoUpdater,
      app,
      powerMonitor,
      Notification,
      getWindow: () => mainWindow,
      isBusy: recordingIsActive,
    });
  });
}

// ------------------------------------------------------------------
// First-run / reconfiguration setup window.
//
// Asks for the Kern host, validates it, persists it to settings.json,
// then swaps to the real app window. Also used to recover when the
// configured host stops answering.
// ------------------------------------------------------------------
function createSetupWindow(errorMessage) {
  if (setupWindow) {
    setupWindow.show();
    setupWindow.focus();
    return;
  }

  setupWindow = new BrowserWindow({
    width: 560,
    height: 420,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#0a0614',
    title: 'Kern setup',
    show: false,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'setup-preload.js'),
    },
  });

  setupWindow.setMenuBarVisibility(false);
  attachEditMenu(setupWindow.webContents);

  const query = {};
  const existing = store.get('kernUrl');
  if (existing) query.current = existing;
  if (errorMessage) query.error = errorMessage;

  setupWindow.loadFile(path.join(__dirname, 'setup.html'), { query });

  setupWindow.once('ready-to-show', () => setupWindow.show());

  setupWindow.on('closed', () => {
    setupWindow = null;
    // Closing setup without ever configuring anything leaves nothing to
    // show, so quit rather than sit invisibly in the tray.
    if (!kernUrl && !mainWindow) {
      app.isQuitting = true;
      app.quit();
    }
  });
}

ipcMain.handle('kern-setup:save', (_event, rawValue) => {
  const normalised = normaliseKernUrl(rawValue);

  if (!normalised) {
    return { ok: false, error: 'That does not look like a valid https address.' };
  }

  store.set('kernUrl', normalised);
  kernUrl = normalised;

  if (setupWindow) {
    const win = setupWindow;
    setupWindow = null;
    win.close();
  }

  if (mainWindow) {
    mainWindow.loadURL(kernUrl);
    mainWindow.show();
    mainWindow.focus();
  } else {
    createWindow();
  }

  return { ok: true, url: normalised };
});

ipcMain.handle('kern-setup:cancel', () => {
  if (setupWindow) setupWindow.close();
  return { ok: true };
});

// ------------------------------------------------------------------
// Browser-choice API for the web app (window.electronAPI.openUrl and
// availableBrowsers, see preload.js).
//
// The page is remote content, so these channels are a trust boundary:
// the call must come from the main window's frame, at the configured
// Kern origin, and the arguments are validated before anything is
// launched. Anything that fails a check gets `false` / `[]`.
// ------------------------------------------------------------------
function isTrustedSender(event) {
  try {
    if (!kernUrl || !mainWindow || mainWindow.isDestroyed()) return false;
    if (event.sender !== mainWindow.webContents) return false;
    return isTrustedOrigin(event.senderFrame && event.senderFrame.url, kernUrl);
  } catch {
    return false;
  }
}

ipcMain.handle('kern:open-url', (event, url, browser) => {
  if (!isTrustedSender(event)) return false;
  const request = parseOpenRequest(url, browser);
  if (!request) return false;
  return launchBrowser(request.browser, request.href);
});

ipcMain.handle('kern:available-browsers', (event) => {
  if (!isTrustedSender(event)) return [];
  return availableBrowsers();
});

// ------------------------------------------------------------------
// Window creation
// ------------------------------------------------------------------
function createWindow() {
  const { x, y, width, height } = store.get('windowBounds');
  const wasMaximized = store.get('windowMaximized');

  mainWindow = new BrowserWindow({
    x,
    y,
    width,
    height,
    minWidth: 800,
    minHeight: 600,

    // Transparency & material (platform-split, see getMaterialOptions).
    // On Windows this deliberately avoids `transparent: true` so window
    // dragging via -webkit-app-region works.
    ...getMaterialOptions(),

    // Frameless with native window controls overlay
    frame: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#00000000',
      symbolColor: '#ffffff',
      height: 36,
    },

    // Security
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },

    // Appearance
    show: false,
    icon: path.join(__dirname, 'assets', 'icon.png'),
  });

  if (wasMaximized) {
    mainWindow.maximize();
  }

  // Show once ready to avoid a white flash
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  attachEditMenu(mainWindow.webContents);

  mainWindow.loadURL(kernUrl);

  // ------------------------------------
  // Dead-host recovery.
  //
  // A wrong or stale host does not fail to load, it loads a 404 page,
  // which is how v1.0.2 silently became a window saying "Not Found".
  // Treat a 4xx/5xx on the top-level frame as a configuration problem
  // and reopen setup instead of leaving a dead window on screen.
  // ------------------------------------
  mainWindow.webContents.on('did-navigate', (_event, url, httpResponseCode) => {
    if (!kernUrl || !isTrustedOrigin(url, kernUrl)) return;
    if (httpResponseCode && httpResponseCode >= 400) {
      createSetupWindow(
        `${kernUrl} answered ${httpResponseCode}. Check the address, or update it if the host has moved.`
      );
    }
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    // -3 is ERR_ABORTED, which fires on ordinary redirects and cancels.
    if (!isMainFrame || errorCode === -3) return;
    createSetupWindow(`Could not reach ${kernUrl} (${errorDescription}).`);
  });

  // ------------------------------------
  // Inject CSS to make body translucent so Mica bleeds through
  // ------------------------------------
  mainWindow.webContents.on('did-finish-load', () => {
    // A page load may follow a sign-in; calls waiting on one retry now.
    recorder?.signInMayHaveChanged();

    // Inject transparency + drag region + titlebar inset variable.
    // Override the opaque dark theme backgrounds so the Windows 11
    // Acrylic material bleeds through. Each layer needs its own
    // alpha or the effect gets buried under opaque paint.
    mainWindow.webContents.insertCSS(`
      :root {
        --titlebar-inset-right: 140px;
      }

      /* Kill ALL opaque backgrounds. Layers stack multiplicatively,
         so even 0.5 + 0.5 = nearly opaque. Make everything very
         thin and let acrylic do the heavy lifting. */

      body {
        background-color: transparent !important;
      }

      /* The outermost grid container */
      .fixed.inset-0 {
        background-color: rgba(10, 6, 20, 0.45) !important;
      }

      /* Purple glow pseudo: tone way down */
      .bg-purple-glow::before {
        opacity: 0.3 !important;
      }

      /* Sidebar, headers, input bars */
      .glass-panel {
        background: rgba(15, 10, 28, 0.30) !important;
      }

      /* Thread content area */
      .glass-surface {
        background: rgba(10, 6, 22, 0.15) !important;
      }

      /* Message bubbles, cards */
      .bg-card,
      .bg-card\\/80,
      .bg-card\\/60,
      .bg-card\\/40,
      [class*="bg-card"] {
        background-color: rgba(18, 12, 32, 0.35) !important;
      }

      /* Secondary surfaces (hover states, badges) */
      .bg-secondary,
      .bg-secondary\\/40,
      .bg-secondary\\/30,
      [class*="bg-secondary"] {
        background-color: rgba(25, 18, 40, 0.30) !important;
      }

      /* Sessions panel */
      .border-l.border-border.glass-panel {
        background: rgba(12, 8, 24, 0.35) !important;
      }

      /* Borders: make them more subtle so they don't create hard lines */
      .border-border,
      .border-b,
      .border-l {
        border-color: rgba(255, 255, 255, 0.06) !important;
      }
    `);

    // Inject a fixed drag bar at the top of the page for window movement.
    // Sits behind the native titlebar overlay buttons (top-right).
    mainWindow.webContents.executeJavaScript(`
      if (!document.getElementById('kern-drag-bar')) {
        const bar = document.createElement('div');
        bar.id = 'kern-drag-bar';
        bar.style.cssText = [
          'position: fixed',
          'top: 0',
          'left: 0',
          'right: 0',
          'height: 36px',
          'z-index: 99999',
          '-webkit-app-region: drag',
          'pointer-events: auto',
        ].join(';');
        document.body.appendChild(bar);
      }
    `);
  });

  // ------------------------------------
  // Open external links in the default browser
  // ------------------------------------
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (kernUrl && isTrustedOrigin(url, kernUrl)) {
      return { action: 'allow' };
    }
    openExternalUrl(url);
    return { action: 'deny' };
  });

  // Catch in-page navigations to external domains
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!kernUrl || !isTrustedOrigin(url, kernUrl)) {
      event.preventDefault();
      openExternalUrl(url);
    }
  });

  // ------------------------------------
  // Persist window bounds
  // ------------------------------------
  const saveBounds = () => {
    if (!mainWindow.isMaximized() && !mainWindow.isMinimized()) {
      store.set('windowBounds', mainWindow.getBounds());
    }
    store.set('windowMaximized', mainWindow.isMaximized());
  };

  mainWindow.on('resize', saveBounds);
  mainWindow.on('move', saveBounds);

  // Hide to tray instead of quitting
  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// ------------------------------------------------------------------
// Local recorder (recorder/desktop-recorder.js owns the wiring)
// ------------------------------------------------------------------
function setupRecorder() {
  recorder = createDesktopRecorder({
    electron: { BrowserWindow, ipcMain, dialog, clipboard, powerMonitor, powerSaveBlocker, Notification, net, screen, session },
    appRoot: __dirname,
    recordingsRoot: recordingsRoot(),
    userData: app.getPath('userData'),
    helperPath: bundledHelperPath(),
    getOrigin: () => kernUrl,
    getMainWindow: () => mainWindow,
    signIn: focusMainWindow,
    openKernUrl,
  });
  recorder.on('state', () => updater?.busyChanged());
  // Fires at most once a second (the tooltip clock); the menu and icon change only with state.
  recorder.on('tray', ({ menuChanged, iconChanged, tooltip, recording }) => {
    if (!tray) return;
    tray.setToolTip(tooltip);
    if (iconChanged && trayIcons) tray.setImage(recording ? trayIcons.recording : trayIcons.idle);
    if (menuChanged) updateTrayMenu();
  });

  // Ctrl+Shift+R is the browser/Kern hard-refresh; use Ctrl+Alt+R so we never steal it.
  const shortcutRegistered = globalShortcut.register('CommandOrControl+Alt+R', () => showRecorder());
  if (!shortcutRegistered) console.error('Recorder shortcut Ctrl+Alt+R could not be registered.');
}

// ------------------------------------------------------------------
// System tray
// ------------------------------------------------------------------
function recorderTrayTemplate() {
  if (!recorder) return [];
  return [
    ...recorder.trayItems().map((item) => ({
      label: item.label,
      enabled: item.enabled !== false,
      click: item.action ? () => recorder.runTrayAction(item.action) : undefined,
    })),
    { type: 'separator' },
  ];
}

// Rebuilt only when the recorder's menu actually changes (see recorder/tray-model.js).
function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    ...recorderTrayTemplate(),
    {
      label: 'Show / Hide Kern',
      click: () => {
        if (mainWindow) mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show();
      },
    },
    {
      label: 'Change Kern address...',
      click: () => createSetupWindow(),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => requestQuit(),
    },
  ]));
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  const size = icon.getSize();
  const recordingIcon = icon.isEmpty() ? icon
    : nativeImage.createFromBitmap(withRecordingDot(icon.toBitmap(), size.width, size.height), size);
  trayIcons = { idle: icon, recording: recordingIcon };
  tray = new Tray(icon);

  tray.setToolTip('Kern');
  updateTrayMenu();

  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

async function requestQuit() {
  if (quitFinalising) return;
  if (recordingIsActive()) {
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Stop recording and quit?',
      message: 'Kern is still recording.',
      detail: 'Quitting stops the recording. Everything recorded so far is saved and transcribed the next time Kern opens.',
      buttons: ['Keep recording', 'Stop and quit'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (result.response !== 1) return;
  }

  quitFinalising = true;
  try {
    // Awaited: the stop and the call's final length are saved before the app exits.
    await recorder?.shutdownForQuit();
  } catch (error) {
    console.error('Recorder shutdown failed:', error);
  } finally {
    app.isQuitting = true;
    app.quit();
  }
}

// ------------------------------------------------------------------
// App lifecycle
// ------------------------------------------------------------------
app.on('window-all-closed', () => {
  // The tray and recorder supervisor own the desktop lifetime on Windows.
  if (process.platform === 'darwin') return;
  if (!tray && !recordingIsActive()) app.quit();
});

app.on('activate', () => {
  // macOS dock click
  if (mainWindow === null) {
    if (kernUrl) {
      createWindow();
    } else {
      createSetupWindow();
    }
  } else {
    mainWindow.show();
  }
});

app.on('before-quit', (event) => {
  if (recordingIsActive() && !quitFinalising) {
    event.preventDefault();
    requestQuit();
    return;
  }
  app.isQuitting = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  recorder?.destroy();
});
