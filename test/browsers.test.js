const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseOpenRequest, isTrustedOrigin, findBrowser, availableBrowsers, launchBrowser, isOutlookWebUrl, kernChromeArgs, KERN_CHROME_FLAGS } = require('../browsers');

test('parseOpenRequest accepts http(s) with chrome or edge', () => {
  assert.deepEqual(parseOpenRequest('https://example.com/a?b=1', 'chrome'), { browser: 'chrome', href: 'https://example.com/a?b=1' });
  assert.deepEqual(parseOpenRequest('http://example.com', 'edge'), { browser: 'edge', href: 'http://example.com/' });
});

test('parseOpenRequest rejects bad browser names', () => {
  for (const b of ['Chrome', 'firefox', '', 'chrome ', undefined, null, 1, {}, ['chrome'], '--flag']) {
    assert.equal(parseOpenRequest('https://example.com', b), null, String(b));
  }
});

test('parseOpenRequest rejects non-http(s) and unparseable urls', () => {
  const bad = [
    'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://example.com',
    'chrome://settings',
    'ms-msdt:/id',
    '--user-data-dir=x',
    '-flag https://example.com',
    'example.com',
    '',
    undefined,
    null,
    42,
    {},
    ['https://example.com'],
  ];
  for (const u of bad) assert.equal(parseOpenRequest(u, 'chrome'), null, String(u));
});

test('isTrustedOrigin matches origin exactly', () => {
  const kern = 'https://kern.example.com';
  assert.equal(isTrustedOrigin('https://kern.example.com/thread/1?x=2', kern), true);
  assert.equal(isTrustedOrigin('https://kern.example.com:443/', kern), true);
  assert.equal(isTrustedOrigin('https://evil.com/', kern), false);
  assert.equal(isTrustedOrigin('https://kern.example.com.evil.com/', kern), false);
  assert.equal(isTrustedOrigin('https://evil.com/https://kern.example.com', kern), false);
  assert.equal(isTrustedOrigin('http://kern.example.com/', kern), false);
  assert.equal(isTrustedOrigin('https://kern.example.com:8443/', kern), false);
  assert.equal(isTrustedOrigin('file:///x', kern), false);
  assert.equal(isTrustedOrigin('data:text/html,hi', kern), false);
  assert.equal(isTrustedOrigin('about:blank', kern), false);
  assert.equal(isTrustedOrigin('', kern), false);
  assert.equal(isTrustedOrigin(undefined, kern), false);
  assert.equal(isTrustedOrigin('https://kern.example.com/', null), false);
  assert.equal(isTrustedOrigin('https://kern.example.com/', 'not a url'), false);
});

test('findBrowser rejects unknown names', () => {
  assert.equal(findBrowser('firefox'), null);
  assert.equal(findBrowser(undefined), null);
  assert.equal(findBrowser('__proto__'), null);
});

test('linux: finds a browser on PATH and spawns it with an args array', { skip: process.platform !== 'linux' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-browsers-'));
  const marker = path.join(dir, 'argv.txt');
  const fake = path.join(dir, 'microsoft-edge');
  fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${marker}"\n`, { mode: 0o755 });

  const oldPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    assert.deepEqual(availableBrowsers(), ['edge']);
    assert.equal(findBrowser('chrome'), null);
    assert.equal(launchBrowser('chrome', 'https://example.com'), false);

    // A hostile-looking but valid URL must arrive as ONE argv element.
    const url = 'https://example.com/?a=1&b=$(touch%20pwned);rm';
    assert.equal(launchBrowser('edge', url), true);
    for (let i = 0; i < 50 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.readFileSync(marker, 'utf8'), url + '\n');
    assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isOutlookWebUrl matches Outlook on the web hosts exactly, https only', () => {
  const yes = [
    'https://outlook.office365.com/owa/?ItemID=AAMk%2Babc&exvsurl=1&viewmodel=ReadMessageItem',
    'https://outlook.office.com/mail/deeplink/compose/AAMk',
    'https://outlook.cloud.microsoft/mail/inbox/id/AAMk',
    'https://OUTLOOK.LIVE.COM/mail/0/',
  ];
  const no = [
    'http://outlook.office365.com/owa/',
    'https://outlook.office365.com.evil.com/owa/',
    'https://evil.com/https://outlook.office.com/',
    'https://office.com/',
    'https://www.outlook.com/',
    'mailto:someone@example.com',
    'not a url',
    undefined,
  ];
  for (const u of yes) assert.equal(isOutlookWebUrl(u), true, u);
  for (const u of no) assert.equal(isOutlookWebUrl(u), false, String(u));
});

test('linux: appWindow passes --app=<url> as one argv element', { skip: process.platform !== 'linux' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kd-browsers-'));
  const marker = path.join(dir, 'argv.txt');
  const fake = path.join(dir, 'microsoft-edge');
  fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$@" > "${marker}"\n`, { mode: 0o755 });

  const oldPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    const url = 'https://outlook.office365.com/owa/?ItemID=AAMk%2Babc&exvsurl=1';
    assert.equal(launchBrowser('edge', url, undefined, { appWindow: true }), true);
    for (let i = 0; i < 50 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.readFileSync(marker, 'utf8'), `--app=${url}\n`);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseOpenRequest accepts kern (Kern Chrome)', () => {
  assert.deepEqual(parseOpenRequest('https://example.com/', 'kern'), { browser: 'kern', href: 'https://example.com/' });
  assert.equal(parseOpenRequest('https://example.com/', 'Kern'), null);
  assert.equal(parseOpenRequest('file:///C:/x', 'kern'), null);
});

test('kernChromeArgs keeps the setup script flags and puts the URL last as one element', () => {
  const url = 'https://example.com/?a=1&b=$(x) --remote-debugging-port=1';
  const args = kernChromeArgs('C:\\Users\\r\\AppData\\Local\\KernChrome', url);
  assert.equal(args[0], '--user-data-dir=C:\\Users\\r\\AppData\\Local\\KernChrome');
  assert.deepEqual(args.slice(1, -1), KERN_CHROME_FLAGS);
  assert.equal(args[args.length - 1], url);
  // The control port Kern reaches through the PC gateway (kern-chrome-setup.ps1).
  assert.ok(KERN_CHROME_FLAGS.includes('--remote-debugging-port=9222'));
});

test('non-Windows: Kern Chrome is never offered', { skip: process.platform === 'win32' }, () => {
  assert.equal(findBrowser('kern'), null);
  assert.equal(availableBrowsers().includes('kern'), false);
  assert.equal(launchBrowser('kern', 'https://example.com'), false);
});
