// ------------------------------------------------------------------
// Browser discovery and launching, plus validation for the renderer
// facing "open this URL in browser X" request.
//
// Deliberately free of any `electron` import so it can be unit tested
// with plain node (see test/browsers.test.js).
//
// Nothing here ever goes through a shell: every launch is a spawn with
// an args array.
// ------------------------------------------------------------------
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const BROWSER_NAMES = ['kern', 'chrome', 'edge'];

// ------------------------------------------------------------------
// Kern Chrome: the separate Chrome profile Kern drives over CDP
// (kern-os browser/pc/kern-chrome-setup.ps1 creates it and a logon task).
// Launching chrome.exe with the same --user-data-dir hands the URL to the
// running instance as a new tab and brings its window forward. If Kern
// Chrome is not running, this starts it, so the flags must match the
// setup script's exactly or Kern loses its control port until the next
// logon.
// ------------------------------------------------------------------
const KERN_CHROME_PROFILE = 'KernChrome';

const KERN_CHROME_FLAGS = [
  '--remote-debugging-port=9222',
  '--remote-allow-origins=*',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--hide-crash-restore-bubble',
];

/** Argv for opening `url` in Kern Chrome. The URL is always the last, single element. */
function kernChromeArgs(profileDir, url) {
  return [`--user-data-dir=${profileDir}`, ...KERN_CHROME_FLAGS, url];
}

/** The Kern Chrome profile directory, or null when this machine has none (or is not Windows). */
function kernChromeProfileDir() {
  if (process.platform !== 'win32') return null;
  const base = process.env.LOCALAPPDATA;
  if (!base) return null;
  const dir = path.join(base, KERN_CHROME_PROFILE);
  return isDir(dir) ? dir : null;
}

const BROWSERS = {
  chrome: {
    win32: [
      { env: 'ProgramFiles', fallback: 'C:\\Program Files', rel: ['Google', 'Chrome', 'Application', 'chrome.exe'] },
      { env: 'ProgramFiles(x86)', fallback: 'C:\\Program Files (x86)', rel: ['Google', 'Chrome', 'Application', 'chrome.exe'] },
      { env: 'LOCALAPPDATA', fallback: '', rel: ['Google', 'Chrome', 'Application', 'chrome.exe'] },
    ],
    darwinApp: 'Google Chrome',
    linuxCommands: ['google-chrome', 'google-chrome-stable'],
  },
  edge: {
    win32: [
      { env: 'ProgramFiles(x86)', fallback: 'C:\\Program Files (x86)', rel: ['Microsoft', 'Edge', 'Application', 'msedge.exe'] },
      { env: 'ProgramFiles', fallback: 'C:\\Program Files', rel: ['Microsoft', 'Edge', 'Application', 'msedge.exe'] },
    ],
    darwinApp: 'Microsoft Edge',
    linuxCommands: ['microsoft-edge', 'microsoft-edge-stable'],
  },
};

function isFile(p) {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return !!p && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** First executable named `command` on PATH, or null. */
function findOnPath(command) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve how to launch a browser on this machine.
 * Returns `{ cmd, argsFor(url) }` or null when it is not installed
 * (or `name` is not a known browser).
 */
function findBrowser(name) {
  if (!BROWSER_NAMES.includes(name)) return null;

  // Kern Chrome is Chrome itself on its own profile, so it exists only
  // where both are present. It never opens as an app window.
  if (name === 'kern') {
    const profileDir = kernChromeProfileDir();
    const chrome = profileDir && findBrowser('chrome');
    if (!chrome) return null;
    return { cmd: chrome.cmd, argsFor: (url) => kernChromeArgs(profileDir, url) };
  }

  const def = BROWSERS[name];

  if (process.platform === 'win32') {
    for (const c of def.win32) {
      const base = process.env[c.env] || c.fallback;
      if (!base) continue;
      const exe = path.join(base, ...c.rel);
      if (isFile(exe)) return { cmd: exe, argsFor: (url, appWindow) => [appWindow ? `--app=${url}` : url] };
    }
    return null;
  }

  if (process.platform === 'darwin') {
    const bundle = `${def.darwinApp}.app`;
    const dirs = ['/Applications', path.join(process.env.HOME || '', 'Applications')];
    if (!dirs.some((d) => isDir(path.join(d, bundle)))) return null;
    return {
      cmd: 'open',
      argsFor: (url, appWindow) =>
        appWindow ? ['-na', def.darwinApp, '--args', `--app=${url}`] : ['-a', def.darwinApp, url],
    };
  }

  for (const command of def.linuxCommands) {
    const found = findOnPath(command);
    if (found) return { cmd: found, argsFor: (url, appWindow) => [appWindow ? `--app=${url}` : url] };
  }
  return null;
}

/** Which of the known browsers are installed here, in a stable order. */
function availableBrowsers() {
  return BROWSER_NAMES.filter((name) => findBrowser(name) !== null);
}

/**
 * Launch `url` in the named browser, detached. Returns true if the
 * process was spawned, false if the browser is missing or spawn threw.
 * `onError` fires if the process fails to start asynchronously, which
 * lets the caller fall back to the OS default browser.
 * `options.appWindow` opens the URL as a standalone app window (Chromium's
 * --app switch): no tabs, no address bar.
 */
function launchBrowser(name, url, onError, options = {}) {
  const found = findBrowser(name);
  if (!found) return false;

  try {
    const args = found.argsFor(url, !!options.appWindow);
    const child = spawn(found.cmd, args, { detached: true, stdio: 'ignore' });
    child.once('error', () => {
      if (onError) onError();
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------
// Validation for the renderer -> main "open in browser" request.
// ------------------------------------------------------------------

/**
 * Validate an untrusted (name, url) pair. Returns `{ browser, href }`
 * with a normalised href, or null for anything that is not exactly
 * "kern" / "chrome" / "edge" plus an http(s) URL.
 */
function parseOpenRequest(url, browser) {
  if (typeof browser !== 'string' || !BROWSER_NAMES.includes(browser)) return null;
  if (typeof url !== 'string' || !url) return null;

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  return { browser, href: parsed.href };
}

// ------------------------------------------------------------------
// Outlook on the web links (Graph webLink, OWA deep links).
//
// New Outlook for Windows cannot be told to open a specific message from
// outside: Microsoft documents only mailto and webcal for it, and no
// olk.exe switch opens an item. These links open in Edge as an app window
// instead, which is the same Outlook web app without browser chrome.
// ------------------------------------------------------------------
const OUTLOOK_WEB_HOSTS = new Set([
  'outlook.office.com',
  'outlook.office365.com',
  'outlook.cloud.microsoft',
  'outlook.live.com',
]);

/** True for an https URL on an Outlook on the web host (exact host match). */
function isOutlookWebUrl(url) {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && OUTLOOK_WEB_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** True when `frameUrl` has exactly the origin of `expectedOrigin`. */
function isTrustedOrigin(frameUrl, expectedOrigin) {
  if (typeof frameUrl !== 'string' || typeof expectedOrigin !== 'string') return false;
  try {
    const origin = new URL(frameUrl).origin;
    // "null" is the origin of file:, data: and sandboxed frames.
    return origin !== 'null' && origin === new URL(expectedOrigin).origin;
  } catch {
    return false;
  }
}

module.exports = {
  BROWSER_NAMES,
  KERN_CHROME_FLAGS,
  kernChromeArgs,
  findBrowser,
  availableBrowsers,
  launchBrowser,
  parseOpenRequest,
  isTrustedOrigin,
  isOutlookWebUrl,
};
