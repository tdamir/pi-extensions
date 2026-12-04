// Shared launcher for the headless-browser skill scripts.
//
// Supports three setups:
//   1. Native (Windows/macOS/Linux) node + native browser            -> direct launch
//   2. WSL node + Linux browser (chromium installed in the distro)   -> direct launch
//   3. WSL node + *Windows* browser (chrome.exe/msedge.exe on /mnt/c)
//      A cross-world launch can never work: Windows Chrome binds its
//      DevTools port to the Windows loopback (Linux node gets ECONNREFUSED,
//      or --remote-debugging-pipe dies mid-handshake) and it rejects the
//      Linux `--user-data-dir` puppeteer creates under /tmp (it pops a
//      "Failed To Create Data Directory" dialog and exits with code 21).
//      So launch() transparently re-executes the calling script under
//      Windows node (node.exe) with Windows-form paths. Disable with
//      HB_NO_WINHANDOFF=1 (then a cross-world launch fails fast with an
//      actionable message instead of hanging).
//
// Exports: launch, openBrowser, watchErrors, doctor, formatError, formatEnv,
//          findChrome, findBrowser, findWindowsNode, isWsl, isWindowsExe,
//          describeEnv, fileUrl, nativePath, windowsPath, posixToWindows,
//          windowsToPosix, isUncPath, looksLikePathToken, handoffToWindows,
//          childOverrides, outPath, displayPath, isNullOut, normalizeOutPath,
//          evaluateUser, wrapUserExpr, settleFrames, analyzePixels, looksBlank,
//          seedStorage, parseSeed, SERVER_PORT_FILE, puppeteer (lazy)
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

let _wsl;
/** True when running inside a WSL Linux distro. */
function isWsl() {
  if (_wsl !== undefined) return _wsl;
  if (process.platform !== 'linux') return (_wsl = false);
  if (process.env.WSL_DISTRO_NAME) return (_wsl = true);
  try { _wsl = /microsoft|wsl/i.test(fs.readFileSync('/proc/version', 'utf8')); }
  catch (e) { _wsl = false; }
  return _wsl;
}

function isWindowsExe(p) { return /\.exe$/i.test(String(p || '')); }

function run(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    return r.status === 0 ? String(r.stdout || '').trim() : null;
  } catch (e) { return null; }
}

/** Windows system drive as seen from WSL, e.g. '/mnt/c'. */
function windowsRoot() {
  const m = /^([a-zA-Z]):/.exec(process.env.SYSTEMROOT || process.env.SystemRoot || 'C:\\WINDOWS');
  return '/mnt/' + (m ? m[1].toLowerCase() : 'c');
}

// ---------------------------------------------------------------------------
// Path conversion between the WSL and Windows views of the same file
// ---------------------------------------------------------------------------

/** '/mnt/c/x' -> 'C:\x'; '/home|/tmp/…' -> '\\wsl.localhost\<distro>\…' (WSL only). */
function posixToWindows(p) {
  p = String(p || '');
  if (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\')) return p;          // already Windows
  const m = /^\/mnt\/([a-zA-Z])(\/|$)/.exec(p);
  if (m) return m[1].toUpperCase() + ':\\' + p.slice(('/mnt/' + m[1]).length).replace(/^\//, '').replace(/\//g, '\\');
  if (isWsl()) {
    const via = run('wslpath', ['-w', p]);                                   // handles /home, /tmp as UNC
    if (via) return via;
  }
  return null;
}

/** 'C:\x' -> '/mnt/c/x'; '\\wsl.localhost\<distro>\x' -> '/x' (best effort, null if impossible). */
function windowsToPosix(p) {
  p = String(p || '');
  const drive = /^([a-zA-Z]):[\\/](.*)$/.exec(p);
  if (drive) return '/mnt/' + drive[1].toLowerCase() + '/' + drive[2].replace(/\\/g, '/');
  const unc = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+\\(.*)$/i.exec(p);                          // \\wsl.localhost\ or \\wsl$\
  if (unc) return '/' + unc[1].replace(/\\/g, '/');
  return null;
}

/** Sentinel output values meaning "don't write a file". */
const NULL_OUT = ['-', '/dev/null', 'NUL', 'nul'];
function isNullOut(p) { return p === false || p === null || NULL_OUT.includes(String(p)); }

/** Absolute path in Windows form, for a Windows process (node.exe / chrome.exe). */
function windowsPath(p) {
  const asIs = String(p || '');
  if (isNullOut(asIs)) return asIs;                                  // /dev/null etc. stay as-is
  if (/^[a-zA-Z]:[\\/]/.test(asIs) || asIs.startsWith('\\\\')) return asIs;
  const abs = path.isAbsolute(asIs) ? asIs : path.resolve(asIs);
  const w = posixToWindows(abs);
  if (!w) throw new Error('Windows Chrome/node cannot read the Linux-only path "' + abs +
    '". Put it under /mnt/<drive>/… (a Windows-visible drive), or install a Linux browser in the distro.');
  return w;
}

/**
 * Absolute path in the form the *current* process (and therefore the browser
 * it drives) can use. Linux-native paths are rejected when a Windows browser
 * would have to read them, instead of failing deep inside Chrome.
 */
function nativePath(p) {
  const asIs = String(p || '');
  if (process.platform === 'win32') return windowsPath(asIs);
  if (/^[a-zA-Z]:[\\/]/.test(asIs)) {
    const posix = windowsToPosix(asIs);
    if (posix) return posix;
  }
  if (asIs.startsWith('\\\\')) {
    const posix = windowsToPosix(asIs);
    if (posix) return posix;
  }
  return path.isAbsolute(asIs) ? asIs : path.resolve(asIs);
}

// Hidden flags used to talk to the node.exe child. WSL interop does not
// reliably forward Linux-set env vars to Windows processes, so the handoff is
// marked (and the browser pinned) on the command line as well as via env.
const HB_CHILD_FLAG = '--hb-win-child';
const HB_CHROME_FLAG = '--hb-chrome';
const HB_MAP_FLAG = '--hb-map';
let _displayMap;
function displayMap() {
  if (_displayMap !== undefined) return _displayMap;
  _displayMap = null;
  const i = process.argv.indexOf(HB_MAP_FLAG);
  if (i > -1 && process.argv[i + 1]) {
    try { _displayMap = JSON.parse(fs.readFileSync(process.argv[i + 1], 'utf8')); } catch (e) { _displayMap = null; }
  }
  return _displayMap;
}
function childOverrides() {
  const i = process.argv.indexOf(HB_CHROME_FLAG);
  return {
    isChild: !!process.env.HB_WIN_CHILD || process.argv.includes(HB_CHILD_FLAG),
    chrome: i > -1 && process.argv[i + 1] ? process.argv[i + 1] : null,
  };
}

/** How a path should be shown to the caller (POSIX form when we were re-execed by WSL). */
function displayPath(p) {
  const s = String(p);
  const map = displayMap();
  if (map && map[s] !== undefined) return map[s];                  // staged file -> what the caller asked for
  if (childOverrides().isChild) {
    const posix = windowsToPosix(s);
    if (posix) return posix;
  }
  return s;
}

/** Any UNC path we produce means "this file lives in the Linux filesystem". */
function isUncPath(p) { return String(p || '').startsWith('\\\\'); }

/** URL for a target that may be a URL, a data: URI, or a path in either world. */
function fileUrl(target) {
  const t = String(target || '');
  if (/^([a-z][a-z0-9+.-]*:)?\/\//i.test(t) || /^(data|blob|javascript):/i.test(t)) return t;
  const p = nativePath(t);
  if (p.startsWith('\\\\')) return 'file:/' + p.replace(/\\/g, '/');          // UNC -> file://host/share/…
  const slash = p.replace(/\\/g, '/');
  return slash.startsWith('/') ? 'file://' + slash : 'file:///' + slash;
}

/**
 * True for argv tokens that are meant to be filesystem paths (used when we
 * have to translate argv without per-flag declarations). Deliberately
 * conservative so JS expressions like `document.title` survive untouched.
 */
function looksLikePathToken(tok) {
  if (typeof tok !== 'string' || !tok || tok.startsWith('-')) return false;
  if (/^(https?|file|data|blob|about|javascript|ws|wss):/i.test(tok)) return false;
  if (tok === '/dev/null') return false;
  if (/[();{}=<>|&]/.test(tok)) return false;                                  // expression, not a path
  if (/^[./]/.test(tok) || tok.includes('/') || tok.includes('\\')) return true;
  if (/\.(png|jpe?g|webp|gif|svg|pdf|html?|json|js|mjs|cjs|css|txt|md|zip|mp4|webm)$/i.test(tok)) return true;
  try { return fs.existsSync(tok); } catch (e) { return false; }
}

/**
 * A Windows-writable temp dir, addressed in POSIX form so the Linux side can
 * stage files into it (files under /home or /tmp are invisible to Windows
 * processes; Chrome also cannot read \\wsl.localhost UNC paths reliably).
 */
function windowsTempRootPosix() {
  const c = [];
  if (process.env.TEMP) c.push(windowsToPosix(process.env.TEMP));
  if (process.env.TMP) c.push(windowsToPosix(process.env.TMP));
  if (process.env.USERPROFILE) c.push(windowsToPosix(process.env.USERPROFILE) + '/AppData/Local/Temp');
  c.push(windowsRoot() + '/Windows/Temp');
  for (const p of c) {
    try { if (p) { fs.mkdirSync(p, { recursive: true }); fs.accessSync(p, fs.constants.W_OK); return p; } } catch (e) {}
  }
  return null;
}

// ---------------------------------------------------------------------------
// Browser / node discovery
// ---------------------------------------------------------------------------

const LINUX_BROWSERS = [
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
];
const MAC_BROWSERS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

/** Browser candidates for the current process, in preference order. */
function browserCandidates() {
  const c = [];
  const add = p => { if (p) c.push(String(p)); };

  if (process.env.CHROME_PATH) add(process.env.CHROME_PATH);

  if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] || 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES (X86)'] || process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const la = process.env.LOCALAPPDATA;
    add(pf + '\\Google\\Chrome\\Application\\chrome.exe');
    add(pf86 + '\\Google\\Chrome\\Application\\chrome.exe');
    if (la) add(la + '\\Google\\Chrome\\Application\\chrome.exe');
    add(pf86 + '\\Microsoft\\Edge\\Application\\msedge.exe');
    add(pf + '\\Microsoft\\Edge\\Application\\msedge.exe');
    // Windows node started from WSL may still be given a /mnt/… CHROME_PATH.
    if (process.env.CHROME_PATH && /^\//.test(process.env.CHROME_PATH)) add(posixToWindows(process.env.CHROME_PATH));
  } else if (process.platform === 'darwin') {
    MAC_BROWSERS.forEach(add);
  } else {
    LINUX_BROWSERS.forEach(add);
    if (isWsl()) {
      // Windows browsers, seen through the /mnt/<drive> mount.
      const root = windowsRoot();
      const pf = process.env['PROGRAMFILES'] || 'C:\\Program Files';
      const pf86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
      const toPosix = w => windowsToPosix(w) || (root + w.replace(/^[a-zA-Z]:/, '').replace(/\\/g, '/'));
      add(toPosix(pf + '\\Google\\Chrome\\Application\\chrome.exe'));
      add(toPosix(pf86 + '\\Google\\Chrome\\Application\\chrome.exe'));
      const up = process.env.USERPROFILE || (process.env.HOME || '').replace(/^\/home\/[^/]+$/, '');
      if (up) add(toPosix(up.replace(/\\$/, '') + '\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'));
      add(toPosix(pf86 + '\\Microsoft\\Edge\\Application\\msedge.exe'));
      add(toPosix(pf + '\\Microsoft\\Edge\\Application\\msedge.exe'));
      if (process.env.CHROME_PATH && /^[a-zA-Z]:/.test(process.env.CHROME_PATH)) add(windowsToPosix(process.env.CHROME_PATH));
    }
  }
  // de-dup, keep order
  const seen = new Set();
  return c.filter(p => (seen.has(p) ? false : (seen.add(p), true)));
}

/**
 * Pick a browser. Returns { executablePath, world, candidates } where
 * world is 'windows' (needs Windows node) or 'native' (works with this node).
 */
function findBrowser() {
  const candidates = browserCandidates();
  if (process.env.CHROME_PATH) {
    let explicit = false;
    try { explicit = fs.existsSync(process.env.CHROME_PATH) || !!fs.existsSync(posixToWindows(process.env.CHROME_PATH) || '') || !!fs.existsSync(windowsToPosix(process.env.CHROME_PATH) || ''); } catch (e) {}
    if (!explicit && !process.env.HB_QUIET) {
      process.stderr.write('note: CHROME_PATH "' + process.env.CHROME_PATH + '" not found — falling back to autodetection\n');
    }
  }
  const checked = [];
  for (const p of candidates) {
    let exists = false;
    try { exists = fs.existsSync(p); } catch (e) {}
    checked.push({ path: p, exists });
    if (!exists) continue;
    const world = (process.platform === 'win32' || !isWindowsExe(p)) ? 'native' : 'windows';
    return { executablePath: p, world, candidates: checked };
  }
  const err = new Error('No Chrome/Edge found. Set CHROME_PATH=/path/to/chrome(.exe).' +
    (isWsl() ? ' (In WSL: a Windows chrome.exe under /mnt/c works too — this skill reruns itself under node.exe.)' : ''));
  err.candidates = checked;
  err.code = 'HB_NO_BROWSER';
  throw err;
}

function findChrome() { return findBrowser().executablePath; }

/** Windows node.exe, for driving a Windows browser from WSL. */
function findWindowsNode() {
  if (process.platform !== 'linux') return null;
  const c = [];
  if (process.env.WSL_WINDOWS_NODE) c.push(process.env.WSL_WINDOWS_NODE);
  const root = windowsRoot();
  c.push(root + '/Program Files/nodejs/node.exe', root + '/Program Files (x86)/nodejs/node.exe');
  const which = run('which', ['node.exe']);
  if (which) which.split('\n').forEach(l => l.trim() && c.push(l.trim()));
  const la = process.env.LOCALAPPDATA && windowsToPosix(process.env.LOCALAPPDATA);
  if (la) c.push(la + '/Programs/nodejs/node.exe');
  for (const p of c) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return null;
}

// ---------------------------------------------------------------------------
// user-data-dir (never let Chrome be handed a directory from the other world)
// ---------------------------------------------------------------------------

function makeUserDataDir(opts = {}) {
  if (opts.userDataDir) return opts.userDataDir;
  if (process.env.HB_USER_DATA_DIR) return process.env.HB_USER_DATA_DIR;
  const dir = path.join(os.tmpdir(), 'hb-chrome-' + process.pid + '-' + Math.random().toString(36).slice(2, 8));
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return dir;
}

// ---------------------------------------------------------------------------
// WSL -> Windows node handoff
// ---------------------------------------------------------------------------

function handoffNeeded(info) {
  if (process.env.HB_NO_WINHANDOFF || childOverrides().isChild) return false;
  return crossWorld(info);
}

/** True when this Linux (WSL) node would have to spawn a Windows browser. */
function crossWorld(info) {
  if (process.platform !== 'linux' || !isWsl()) return false;
  return !!(info && info.world === 'windows');
}

/**
 * Re-run the current script under Windows node so a Windows browser can be
 * driven from WSL. `opts.pathOptions` names flags whose value is a path
 * (without the leading --); `opts.positional` lists argv indices that are
 * paths. Returns { code } when the child ran (caller should exit with it),
 * or null when no handoff applies.
 */
function handoffToWindows(opts = {}) {
  let info;
  try { info = opts.executablePath ? { executablePath: opts.executablePath, world: isWindowsExe(opts.executablePath) ? 'windows' : 'native' } : findBrowser(); }
  catch (e) { return null; }                                        // let the caller report discovery failure
  if (!handoffNeeded(info)) return null;

  const node = findWindowsNode();
  if (!node) return { code: null, error: crossWorldError(info) };

  const pathOptions = new Set((opts.pathOptions || []).concat(['out', 'jsfile', 'script']));
  const positional = new Set(opts.positional || [2]);
  const staging = [];
  const stagedIn = [];
  const display = {};                                               // staged Windows path -> path the caller meant

  // One argv token -> the form node.exe needs. Files under /mnt/<drive> are the
  // same file on both sides; Linux-only files (/tmp, /home) are invisible to
  // Windows processes, so inputs are staged into a Windows temp dir and
  // outputs are copied back once the child is done.
  function toChildArg(tok) {
    if (isNullOut(tok)) return tok;
    const abs = path.isAbsolute(tok) ? tok : path.resolve(tok);
    const w = posixToWindows(abs);
    if (!w) throw new Error('cannot convert path for Windows: ' + abs);
    if (!isUncPath(w)) return w;                                  // drive-letter path: shared by both worlds
    const tmpRoot = windowsTempRootPosix();
    if (!tmpRoot) {
      throw new Error('"' + abs + '" is in the Linux filesystem, which Windows Chrome cannot read, and no '
        + 'Windows-writable temp dir was found. Put it under /mnt/<drive>/… or install a Linux browser (apt install chromium).');
    }
    const stagedPosix = path.join(tmpRoot, 'hb-stage', Date.now().toString(36) + '-' + process.pid + '-' + path.basename(abs));
    try { fs.mkdirSync(path.dirname(stagedPosix), { recursive: true }); } catch (e) {}
    if (fs.existsSync(abs)) {
      fs.copyFileSync(abs, stagedPosix);
      stagedIn.push(stagedPosix);
      display[windowsPath(stagedPosix)] = abs;
      return windowsPath(stagedPosix);
    }
    staging.push({ src: stagedPosix, dst: abs });                   // output: copy back after the child exits
    display[windowsPath(stagedPosix)] = abs;
    return windowsPath(stagedPosix);
  }

  const isUrlToken = t => /^([a-z][a-z0-9+.-]*:)?\/\//i.test(t) || /^(data|blob|javascript):/i.test(t);

  let translate;
  try {
    // token i of argv.slice(1) is argv[i+1]; the preceding token is argv[i]
    translate = process.argv.slice(1).map((tok, i) => {
      if (i === 0) return windowsPath(tok);                         // this script, for node.exe
      const prev = process.argv[i];
      if (/^--/.test(prev) && pathOptions.has(prev.slice(2))) return toChildArg(tok);  // declared path flag
      if (positional.has(i + 1) && !isUrlToken(tok)) return toChildArg(tok);           // declared positional
      return looksLikePathToken(tok) ? toChildArg(tok) : tok;                           // best-effort
    });
  } catch (e) { return { code: null, error: e }; }

  const env = Object.assign({}, process.env, {
    HB_WIN_CHILD: '1',
    CHROME_PATH: windowsPath(info.executablePath),
  });
  // WSL does not forward Linux-set env vars to Windows processes, so also mark
  // the child and pin the chosen browser on the command line.
  translate.push(HB_CHILD_FLAG, HB_CHROME_FLAG, windowsPath(info.executablePath));
  if (process.env.WSL_DISTRO_NAME) translate.push('--hb-distro', process.env.WSL_DISTRO_NAME);
  // Make Linux-style require() paths work inside the Windows child.
  try { translate.unshift('--require', windowsPath(path.join(__dirname, 'win-loader.js'))); } catch (e) {}
  let mapFile = null;
  if (Object.keys(display).length) {
    try {
      mapFile = path.join(windowsTempRootPosix(), 'hb-stage', 'hbmap-' + process.pid + '-' + Math.random().toString(36).slice(2, 8) + '.json');
      fs.mkdirSync(path.dirname(mapFile), { recursive: true });
      fs.writeFileSync(mapFile, JSON.stringify(display));
      translate.push(HB_MAP_FLAG, windowsPath(mapFile));
    } catch (e) { mapFile = null; }
  }
  if (!process.env.HB_QUIET) {
    process.stderr.write('note: WSL + Windows browser (' + info.executablePath + ') -> rerunning under node.exe: ' + node + '\n');
  }
  const r = spawnSync(node, translate, { stdio: 'inherit', env });
  for (const s of staging) {                                        // deliver staged outputs
    try {
      if (fs.existsSync(s.src)) { fs.mkdirSync(path.dirname(s.dst), { recursive: true }); fs.copyFileSync(s.src, s.dst); fs.rmSync(s.src, { force: true }); }
    } catch (e) {}
  }
  if (mapFile) { try { fs.rmSync(mapFile, { force: true }); } catch (e) {} }
  for (const p of stagedIn) { try { fs.rmSync(p, { force: true }); } catch (e) {} }   // staged inputs
  if (r.error) return { code: null, error: crossWorldError(info, r.error) };
  return { code: r.status === null ? 1 : r.status };
}

function crossWorldError(info, cause) {
  const lines = [
    'Cannot drive the Windows browser "' + (info && info.executablePath) + '" from Linux node in WSL.',
    'Windows Chrome binds its DevTools port to the Windows loopback and rejects Linux --user-data-dir paths,',
    'so the script must run under Windows node (node.exe) — normally this happens automatically.',
  ];
  const node = findWindowsNode();
  lines.push(node
    ? 'node.exe found at ' + node + ' but the handoff did not run (HB_NO_WINHANDOFF set?). Unset it, or run manually:'
    : 'node.exe not found. Install Node.js for Windows, or set WSL_WINDOWS_NODE=/mnt/c/Program Files/nodejs/node.exe,');
  let winExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  try { if (info) winExe = windowsPath(info.executablePath); } catch (e) {}
  lines.push('  CHROME_PATH="' + winExe + '" node.exe <this-script> <windows-form-paths>');
  lines.push('Alternative: install a Linux browser in the distro (apt install chromium) and it will be used directly.');
  if (cause) lines.push('cause: ' + (cause.message || cause));
  return new Error(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

function describeEnv() {
  let pptrVersion = null;
  try { pptrVersion = require('puppeteer-core/package.json').version; } catch (e) {}
  let info = null, err = null;
  try { info = findBrowser(); } catch (e) { err = e.message; }
  const plan = info
    ? (crossWorld(info)
        ? (handoffNeeded(info)
            ? (findWindowsNode() ? 'handoff to node.exe: ' + findWindowsNode() : 'BLOCKED: no node.exe found (needed for the Windows browser)')
            : 'BLOCKED: cross-world launch (Linux node + Windows browser) — unset HB_NO_WINHANDOFF or use node.exe')
        : 'launch directly from this node')
    : 'BLOCKED: no browser found';
  return {
    platform: process.platform, arch: process.arch,
    node: process.execPath, nodeVersion: process.version,
    wsl: isWsl() ? (process.env.WSL_DISTRO_NAME || 'yes') : false,
    puppeteerCore: pptrVersion,
    browser: info ? { path: info.executablePath, world: info.world } : null,
    browserError: err,
    chromePathEnv: process.env.CHROME_PATH || null,
    windowsNode: process.platform === 'linux' ? findWindowsNode() : undefined,
    userDataDir: path.join(os.tmpdir(), 'hb-chrome-<pid>-<rand>'),
    plan,
  };
}

function formatEnv(d) {
  const rows = [
    ['platform', d.platform + '/' + d.arch],
    ['node', d.node + ' (' + d.nodeVersion + ')'],
    ['wsl', String(d.wsl)],
    ['puppeteer-core', String(d.puppeteerCore)],
    ['CHROME_PATH', d.chromePathEnv || '(unset)'],
    ['browser', d.browser ? d.browser.path + ' [' + d.browser.world + ']' : '(none) ' + (d.browserError || '')],
    ['plan', d.plan],
  ];
  if (d.windowsNode !== undefined) rows.push(['node.exe', d.windowsNode || '(not found)']);
  rows.push(['user-data-dir', d.userDataDir]);
  const w = rows.reduce((m, r) => Math.max(m, r[0].length), 0);
  return rows.map(r => '  ' + r[0].padEnd(w) + '  ' + r[1]).join('\n');
}

function hintsFor(message, envInfo) {
  const msg = String(message || '');
  const h = [];
  if (/ECONNREFUSED|WS endpoint|Timed out while waiting|Failed to launch|Code: 21|Target closed|Cannot drive the Windows browser|cross-world/i.test(msg)) {
    if (isWsl()) h.push('In WSL a Windows chrome.exe must be driven by node.exe (DevTools is on the Windows loopback). The skill does this automatically — check the "plan" line above; HB_NO_WINHANDOFF must be unset and node.exe must exist (WSL_WINDOWS_NODE overrides its location).');
    h.push('Chrome cannot use a Linux user-data-dir (/tmp/…) — it shows "Failed To Create Data Directory" and exits with code 21. This skill always passes its own dir; do not override it with a /tmp path.');
    if (isWsl()) h.push('Linux-only alternative: install chromium in the distro (apt install chromium) and no handoff is needed.');
  }
  if (/No Chrome\/Edge found/i.test(msg)) {
    h.push('Set CHROME_PATH to a browser this process can execute: /mnt/c/…/chrome.exe under WSL (it gets translated for the handoff), C:\\Program Files\\… on Windows, /usr/bin/chromium in a Linux distro, or /Applications/… on macOS.');
  }
  if (/ERR_INVALID_ARG_TYPE|ENOENT.*chrome|Browser was not found/i.test(msg)) {
    h.push('The browser path is in the other world\'s form: pass /mnt/c/…/chrome.exe to Linux node and C:\\…\\chrome.exe to node.exe — the skill converts either form when it can.');
  }
  if (/not find module 'puppeteer-core'/i.test(msg)) {
    h.push('puppeteer-core is missing: npm install in the package root (or this skill directory).');
  }
  return h;
}

/** Wrap an error for console output: message + environment + hints. */
function formatError(err) {
  const msg = (err && err.message) || String(err);
  let env = null;
  try { env = describeEnv(); } catch (e) {}
  let out = 'FATAL ' + msg;
  if (env) out += '\n' + formatEnv(env);
  const hints = hintsFor(msg, env);
  if (hints.length) out += '\nHINTS:\n' + hints.map(h => '  - ' + h).join('\n');
  if (process.env.HB_DEBUG && err && err.stack) out += '\n' + err.stack;
  return out;
}

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

// Flags: SwiftShader WebGL so three.js/WebGL pages render in headless too.
// Background-throttling flags keep rAF running for headless screenshots.
function defaultArgs(opts = {}, userDataDir) {
  const args = [
    '--headless=new', '--no-sandbox', '--disable-gpu-sandbox', '--hide-scrollbars',
    '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
  ];
  if (opts.webgl !== false) {
    args.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
  }
  if (userDataDir) args.push('--user-data-dir=' + userDataDir);
  return args.concat(opts.args || []);
}

async function launch(opts = {}) {
  // Custom scripts get the WSL handoff for free: rerun the whole script under
  // node.exe before any browser work happens.
  if (!opts._child && !opts.noHandoff) {
    const h = handoffToWindows({ executablePath: opts.executablePath });
    if (h && h.code !== null && h.code !== undefined) process.exit(h.code);
    if (h && h.error) throw h.error;
  }

  const puppeteer = require('puppeteer-core');
  const overrides = childOverrides();
  const chosen = opts.executablePath || overrides.chrome || null;
  const info = chosen
    ? { executablePath: chosen, world: (process.platform === 'win32' || !isWindowsExe(chosen)) ? 'native' : 'windows' }
    : findBrowser();

  // Never hand a Windows Chrome a Linux profile dir: it pops "Failed To Create
  // Data Directory" and exits with code 21. Cross-world launches must go
  // through node.exe (the handoff above), no matter what HB_NO_WINHANDOFF says.
  if (crossWorld(info)) throw crossWorldError(info);

  const executablePath = process.platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(info.executablePath)
    ? (posixToWindows(info.executablePath) || info.executablePath)
    : info.executablePath;

  const userDataDir = makeUserDataDir(opts);
  const launchOpts = {
    executablePath,
    args: defaultArgs(opts, userDataDir),
    defaultViewport: { width: opts.width || 1280, height: opts.height || 800, deviceScaleFactor: opts.dpr || 1 },
    ...(opts.launch || {}),
  };
  if (process.env.HB_DEBUG) launchOpts.dumpio = true;

  let browser;
  try {
    browser = await puppeteer.launch(launchOpts);
  } catch (e) {
    e.message = e.message + '\n  executablePath: ' + executablePath +
      '\n  user-data-dir:  ' + userDataDir;
    e.envInfo = describeEnv();
    throw e;
  }
  // Best-effort cleanup of the profile we created (Chrome can hold handles
  // briefly after close, so retry; concurrent callers share one attempt).
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let removed = null;
  const removeProfile = () => {
    if (opts.userDataDir || process.env.HB_USER_DATA_DIR) return Promise.resolve(true);
    if (!removed) {
      removed = (async () => {
        for (let i = 0; i < 10; i++) {
          try { fs.rmSync(userDataDir, { recursive: true, force: true }); return true; } catch (e) { /* retry */ }
          await sleep(200);
        }
        return false;
      })();
    }
    return removed;
  };
  browser.on('disconnected', () => { removeProfile(); });
  process.once('exit', () => {                          // crashed before close()
    if (removed || opts.userDataDir || process.env.HB_USER_DATA_DIR) return;
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (e) {}
  });
  const origClose = browser.close.bind(browser);
  browser.close = async () => { try { return await origClose(); } finally { await removeProfile(); } };
  browser.hbInfo = { executablePath, userDataDir, world: info.world };
  return browser;
}

// Collect console errors / page errors / failed requests.
// opts.console:true also captures non-error console output (log/info/warn/debug)
// into opts.info (an array you can print) — it never affects the error/exit status.
function watchErrors(page, bag, opts = {}) {
  const cap = opts.console ? 200 : 50;
  const info = opts.info || null;
  const seen = new Set(), seenInfo = new Set();
  const push = (line, to, set, limit) => {
    if (to.length >= limit || set.has(line)) return;
    set.add(line);
    to.push(line);
  };
  page.on('pageerror', e => push('PAGEERROR: ' + e.message, bag, seen, cap));
  page.on('console', m => {
    if (m.type() === 'error') push('CONSOLE: ' + String(m.text()).slice(0, 300), bag, seen, cap);
    else if (opts.console && info) push('[' + m.type() + '] ' + String(m.text()).slice(0, 300), info, seenInfo, 200);
  });
  page.on('requestfailed', r => push('REQFAIL: ' + String(r.url()).slice(0, 120) + ' ' + ((r.failure() || {}).errorText || ''), bag, seen, cap));
  return bag;
}

// ---------------------------------------------------------------------------
// Browser reuse: --connect / serve daemon
// ---------------------------------------------------------------------------

/** Port file written by serve.js (same-world discovery for --connect auto). */
function SERVER_PORT_FILE() { return path.join(os.tmpdir(), 'hb-server.json'); }

/**
 * Get a browser: launch() by default, or attach to a running one
 * (opts.connect = 'auto' | 'host:port' | 'http://host:port'). With a connected
 * browser, close() only disconnects — the shared browser keeps running.
 */
async function openBrowser(opts = {}) {
  if (!opts.connect) return launch(opts);
  const puppeteer = require('puppeteer-core');
  let url = String(opts.connect);
  if (url === 'auto' || url === 'true') {
    const f = SERVER_PORT_FILE();
    let info = null;
    try { info = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
    if (!info || !info.browserURL) {
      throw new Error('--connect auto: no hb serve daemon found (' + f + '). Start one: node "<skill-dir>/scripts/serve.js" --port <N>, or pass --connect http://127.0.0.1:<port>');
    }
    url = info.browserURL;
  }
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  let browser;
  try {
    browser = await puppeteer.connect({ browserURL: url, defaultViewport: null });
  } catch (e) {
    const err = new Error('cannot connect to a running browser at ' + url +
      ' — is "serve.js" (or Chrome with --remote-debugging-port) running on this machine? Under WSL, a Windows-side browser must be reached from node.exe (the handoff does this automatically for the skill scripts). cause: ' + (e && e.message || e));
    err.cause = e;
    throw err;
  }
  browser.close = async () => { try { browser.disconnect(); } catch (e) {} };   // never kill the shared browser
  browser.hbInfo = { connected: url };
  return browser;
}

// ---------------------------------------------------------------------------
// User-provided JavaScript (eval.js --js, interact.js eval / waitForFunction)
// ---------------------------------------------------------------------------

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/**
 * Wrap a user snippet so BOTH `expr` and `stmt; stmt; lastExpr` work —
 * the old `return (${src})` wrapping died on any ';' (top reported error).
 * Strategy: try as one expression; else try "head statements + return last
 * expression"; else plain async function body (needs explicit `return`).
 * Returns an async function *body* string.
 */
function wrapUserExpr(src) {
  const s = String(src == null ? '' : src).trim();
  try { new AsyncFunction('return (' + s + ');'); return 'return (' + s + ');'; } catch (e) {}
  const noTail = s.replace(/;\s*$/, '');
  const cut = noTail.lastIndexOf(';');
  if (cut > -1) {
    const head = noTail.slice(0, cut + 1), last = noTail.slice(cut + 1).trim();
    if (last && !/^(return|throw|if|for|while|do|else|try|switch|function|class|const|let|var)\b/.test(last)) {
      try { new AsyncFunction(head + '\nreturn (' + last + ');'); return head + '\nreturn (' + last + ');'; } catch (e) {}
    }
  }
  try { new AsyncFunction(s); return s; } catch (e) {}
  const err = new Error('cannot evaluate JS (not a valid expression or statement list): ' + s.slice(0, 120));
  err.code = 'HB_BAD_EXPR';
  throw err;
}

/** Evaluate a user snippet (expression or statement list) and return its value. */
async function evaluateUser(page, src) {
  return page.evaluate(`(async()=>{${wrapUserExpr(src)}})()`);
}

/** waitForFunction source for a user condition (expression or statement list). */
function waitFnSource(src) { return `(async()=>{${wrapUserExpr(src)}})`; }

/**
 * Wait `frames` animation frames (so a freshly loaded/rAF-driven app has
 * actually painted), bounded by timeoutMs so broken pages cannot hang.
 */
async function settleFrames(page, opts = {}) {
  const frames = opts.frames || 2, timeoutMs = opts.timeoutMs || 3000;
  try {
    await Promise.race([
      page.evaluate(n => new Promise(res => {
        let i = 0;
        const tick = () => (++i >= n ? res() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }), frames),
      new Promise(r => setTimeout(r, timeoutMs)),
    ]);
  } catch (e) { /* rAF unavailable/broken: caller's timeouts still apply */ }
}

// ---------------------------------------------------------------------------
// Screenshot quality check (no image deps: decode the PNG inside a blank page)
// ---------------------------------------------------------------------------

/** Statistics for a base64 PNG: unique color buckets + luma spread. */
async function analyzePixels(browser, base64Png) {
  const p = await browser.newPage();
  try {
    await p.goto('about:blank');
    return await p.evaluate(async b64 => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('png decode failed')); img.src = 'data:image/png;base64,' + b64; });
      const w = Math.max(1, Math.min(64, img.width)), h = Math.max(1, Math.min(64, img.height));
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d'); g.drawImage(img, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      const uniq = new Set(); let sum = 0, sq = 0, min = 255, max = 0; const n = d.length / 4;
      for (let i = 0; i < d.length; i += 4) {
        uniq.add(((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4));
        const l = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        sum += l; sq += l * l; if (l < min) min = l; if (l > max) max = l;
      }
      const mean = sum / n;
      return { uniq: uniq.size, lumaMean: Math.round(mean), lumaStd: Math.round(Math.sqrt(Math.max(0, sq / n - mean * mean))), lumaRange: Math.round(max - min), width: img.width, height: img.height };
    }, base64Png);
  } finally { try { await p.close(); } catch (e) {} }
}

/** True when a screenshot has (almost) no visible content. */
function looksBlank(stats) { return !!stats && stats.uniq <= 3 && stats.lumaRange <= 8; }

// ---------------------------------------------------------------------------
// localStorage pre-seeding
// ---------------------------------------------------------------------------

/** Parse a --seed value: JSON object, or `key=value;key2=value2`. */
function parseSeed(v) {
  if (!v) return null;
  if (typeof v === 'object') return v;
  try { const o = JSON.parse(v); if (o && typeof o === 'object') return o; } catch (e) {}
  const o = {};
  for (const kv of String(v).split(';')) {
    const i = kv.indexOf('=');
    if (i > 0) o[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  return Object.keys(o).length ? o : null;
}

/** Seed localStorage before any page script runs (set this up before goto). */
async function seedStorage(page, seed) {
  const obj = parseSeed(seed);
  if (!obj) return false;
  await page.evaluateOnNewDocument(o => {
    try { for (const [k, v] of Object.entries(o)) localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); } catch (e) {}
  }, obj);
  return true;
}

// ---------------------------------------------------------------------------
// Output path helpers
// ---------------------------------------------------------------------------

/**
 * Fix the classic Windows pitfall: a Git-Bash style '/tmp/x.png' handed to
 * native Windows node resolves against the *cwd drive* (D:\tmp\…). Map it to
 * the real temp dir instead of silently writing somewhere surprising.
 */
function normalizeOutPath(p) {
  if (isNullOut(p)) return p;
  const s = String(p);
  if (process.platform === 'win32' && /^\/(tmp|home)\//i.test(s)) {
    return path.join(os.tmpdir(), path.posix.basename(s));
  }
  return s;
}

/** Screenshot destination: '/dev/null', 'NUL' and '-' mean "don't write a file". */
function outPath(raw, def) {
  const p = raw === undefined ? def : raw;
  return isNullOut(p) ? null : p;
}

/** One-shot environment + smoke test, shared by scripts/doctor.js and --doctor. */
async function doctor(opts = {}) {
  if (childOverrides().isChild) console.log('--- WSL handoff child (Windows node) ---');
  const d = describeEnv();
  console.log(formatEnv(d));
  if (opts.test === false) return { ok: !!d.browser, env: d };
  if (!d.browser) { console.log('SMOKE TEST: skipped (no browser)'); return { ok: false, env: d }; }
  const t0 = Date.now();
  try {
    const b = await launch({ width: 320, height: 200, webgl: false, noHandoff: !!process.env.HB_NO_WINHANDOFF });
    const p = await b.newPage();
    await p.goto('data:text/html,<title>hb-doctor</title><h1>ok</h1>', { waitUntil: 'domcontentloaded', timeout: 30000 });
    const title = await p.title();
    let webgl = 'n/a';
    try { webgl = await p.evaluate('(()=>{const c=document.createElement("canvas");const g=c.getContext("webgl")||c.getContext("experimental-webgl");return g?(g.getParameter(g.VERSION)||"webgl ok"):"no webgl";})()'); } catch (e) {}
    await b.close();
    console.log('SMOKE TEST: OK (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)  title=' + title + '  webgl=' + webgl);
    return { ok: true, env: d };
  } catch (e) {
    console.log('SMOKE TEST: FAILED — ' + String(e && e.message).split('\n').join('\n  '));
    const hints = hintsFor(e && e.message, d);
    if (hints.length) console.log('HINTS:\n' + hints.map(h => '  - ' + h).join('\n'));
    return { ok: false, env: d, error: e };
  }
}

module.exports = {
  launch, openBrowser, watchErrors, doctor, formatError, formatEnv,
  findChrome, findBrowser, findWindowsNode, describeEnv,
  fileUrl, nativePath, windowsPath, posixToWindows, windowsToPosix, looksLikePathToken,
  handoffToWindows, isWsl, isWindowsExe, outPath, displayPath, isNullOut, isUncPath, childOverrides,
  normalizeOutPath, evaluateUser, wrapUserExpr, waitFnSource, settleFrames,
  analyzePixels, looksBlank, seedStorage, parseSeed, SERVER_PORT_FILE,
};

// Custom scripts should never `require('puppeteer-core')` directly (it breaks
// from arbitrary cwd and across the WSL handoff). Hand it out from here.
Object.defineProperty(module.exports, 'puppeteer', { get: () => require('puppeteer-core') });
