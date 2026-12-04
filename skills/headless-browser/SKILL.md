---
name: headless-browser
description: Run headless Chrome/Edge via puppeteer-core (installed with this package, or bundled in this skill's node_modules when installed standalone) to take screenshots, evaluate page JavaScript, or drive scripted UI interactions (click/type/keys/scroll). Use when you need to screenshot a local HTML file or web page, verify rendered output or WebGL scenes, inspect the DOM, collect console/page errors, or automate a browser flow without downloading a browser. Works from Windows, macOS, Linux and WSL (under WSL it reruns itself under node.exe automatically). DO NOT USE FOR interactive human-in-the-loop browsing (use browser-tools instead).
compatibility: Requires Google Chrome or Microsoft Edge installed (override with CHROME_PATH env var). Node.js on PATH. Windows, macOS, Linux. Under WSL a Windows browser is driven through node.exe (installed on the Windows side); or install chromium inside the distro to stay Linux-native.
---

# Headless browser (puppeteer-core)

All scripts live in `scripts/` relative to this skill directory and
`require('puppeteer-core')` — when installed as part of the pi-extensions
package it comes from the package root's `node_modules`; run them with plain
`node`. Browser is auto-detected (Chrome → Edge → chromium);
set `CHROME_PATH` to force a specific binary.

Run from anywhere, e.g. (replace `<skill-dir>` with this skill's directory):

```bash
node "<skill-dir>/scripts/shot.js" ./index.html --out shot.png --width 1440 --height 860
```

**Something failing to launch? Run the doctor first — one call, no guessing:**

```bash
node "<skill-dir>/scripts/doctor.js"          # env, chosen browser, plan, smoke test
node "<skill-dir>/scripts/doctor.js" --json    # machine-readable
```

## Screenshot a page

`scripts/shot.js <url|file> [options]` — prints `saved <file>` plus any
page/console/network errors (exit code 1 if errors occurred).

- `--out f.png` (default shot.png; `-` or `/dev/null` writes no file), `--no-shot`
- `--width N --height N`, `--full` (full page)
- `--waitfor "window.APP!==undefined"` — waitForFunction before the shot
- `--wait <ms>` — settle delay after load (default 1000; raise for animations/WebGL)
- `--timeout <ms>` — goto timeout (default 60000)
- `--no-webgl` — drop SwiftShader flags if not needed
- `--doctor` — same output as `doctor.js`

WebGL works headless: the launcher adds `--use-gl=angle --use-angle=swiftshader
--enable-unsafe-swiftshader`, plus flags that disable background throttling so
`requestAnimationFrame` keeps running. For apps that render on demand (only on
invalidate), prefer calling their own frame/render hook via eval.js instead of
relying on time-based waits.

## Evaluate JavaScript

`scripts/eval.js <url|file> --js "<expr>"` — prints `RESULT: <json>` + errors.
The expression is awaited, so async code works: `--js "await fetch('/api').then(r=>r.json())"`.
Use `--jsfile probe.js` for longer probes (file must evaluate to a JSON-serializable value).
Handy for DOM assertions: `--js "getComputedStyle(document.querySelector('#x')).color"`.

## Scripted UI interaction

`scripts/interact.js <url|file> --script actions.json [--out final.png] [--no-shot]`

actions.json is an array of steps:

```json
[
  { "waitForFunction": "window.ready===true" },
  { "click": "#login" },
  { "type": { "selector": "#user", "text": "admin" } },
  { "keys": "Enter" },
  { "waitForSelector": ".dashboard", "timeout": 5000 },
  { "clickText": "Settings" },
  { "keys": "Control+a" },
  { "scroll": { "x": 0, "y": 800 } },
  { "eval": "document.title" },
  { "screenshot": "after.png" }
]
```

Supported steps: `wait`, `waitForFunction`, `waitForSelector`, `click`
(selector), `clickText` (visible element containing text), `type`, `keys`
(puppeteer key names, an array to hold several, `Mod+Key`/`Control+a` chords),
`keyDown`/`keyUp` (hold a key — for games/continuous input), `scroll`,
`move`/`down`/`up` (mouse drag), `eval`, `screenshot` (`"-"` or `/dev/null`
skips the file; names resolve relative to the actions file). Each run ends
with a final screenshot and an error report.

## Running under WSL (Linux shell + Windows Chrome)

A Windows `chrome.exe` can never be driven by Linux node: Chrome binds its
DevTools port to the *Windows* loopback (Linux gets `ECONNREFUSED`, and
`pipe` mode dies mid-handshake) and it cannot create its profile in a Linux
path (`/tmp/…` → "Failed To Create Data Directory" dialog, exit code 21).
So these scripts detect that situation and **rerun themselves under
`node.exe`** with Windows-form paths:

```bash
# works as-is from a WSL shell — no CHROME_PATH, no node.exe fiddling:
node /mnt/d/…/skills/headless-browser/scripts/shot.js ./app.html --out shot.png
note: WSL + Windows browser (/mnt/c/Program Files/Google/Chrome/Application/chrome.exe) -> rerunning under node.exe: /mnt/c/Program Files/nodejs/node.exe
saved /mnt/d/…/workspace/shot.png
NO ERRORS
```

What it handles for you:

- **Browser discovery** looks under `/mnt/c/Program Files/…` too, and accepts
  `CHROME_PATH` in either form (`/mnt/c/…/chrome.exe` or `C:\…\chrome.exe`).
- **Paths** in argv are converted per side (`/mnt/d/x` ↔ `D:\x`); printed
  results come back in the POSIX form you passed.
- **Linux-only files** (`/tmp`, `/home`): inputs are staged into a
  Windows-writable temp dir, outputs are staged back. Prefer working under
  `/mnt/<drive>/…` anyway — it needs no copying.
- **Custom scripts** (below) get the same handoff automatically, and a loader
  makes `require('/mnt/d/…/lib.js')` work inside the Windows child.
- **Fail fast**: if the handoff is impossible (no Windows node) you get an
  actionable message with the manual command, not a 30 s hang.

| env var | effect |
|---|---|
| `CHROME_PATH` | force a browser (either path form); warned-and-ignored if missing |
| `WSL_WINDOWS_NODE` | force the `node.exe` used for the handoff |
| `HB_NO_WINHANDOFF=1` | never rerun under node.exe (diagnostics; cross-world launches then fail fast) |
| `HB_USER_DATA_DIR` | use a fixed Chrome profile dir instead of a fresh temp one |
| `HB_QUIET=1` | suppress the `note:` lines; `HB_DEBUG=1` adds dumpio + stack traces |

If you would rather stay Linux-native, `sudo apt install chromium` (or
`chromium-browser`) inside the distro — it is preferred over the Windows
browser when present and no handoff happens.

## Writing custom scripts

For anything these three don't cover, write a one-off script and start with:

```js
const { launch, watchErrors } = require('<skill-dir>/scripts/lib.js');
const b = await launch({ width: 1280, height: 800 });
const page = await b.newPage();
const errs = watchErrors(page, []);
await page.goto('file:///' + require('path').resolve('app.html').split('\\').join('/'));
await page.keyboard.down('Shift');            // hold keys, drive the game loop, …
await b.close();
console.log(errs.length ? errs : 'NO ERRORS');
```

`lib.js` exposes `launch(opts)` (viewport, SwiftShader + anti-throttling args,
`opts.executablePath`, `opts.userDataDir`, `opts.webgl:false`, plus the WSL
handoff), `watchErrors(page, bag)`, `doctor()`, `formatError(err)`,
`fileUrl(target)`, `nativePath(p)`, `windowsPath(p)`, `posixToWindows(p)`,
`windowsToPosix(p)`, `findBrowser()`, `findWindowsNode()`, `describeEnv()`,
`isWsl()`, `outPath(v)` and `displayPath(p)`.

## Tips

- Always pass `--waitfor` for apps with async init (module loaders, WASM) —
  `networkidle2` alone can fire before the app is ready.
- Screenshots of animating pages: add `--wait 2000+` so first paint/layout settles.
- File paths are auto-converted to `file:///` URLs; pass Windows or POSIX paths.
- To verify "does the page load cleanly", check for `NO ERRORS` output from shot.js.
- Errors print the resolved browser, node, user-data-dir and "plan" plus hints —
  read those lines before probing Chrome/node paths by hand.
- Never point these scripts at authenticated sessions or private pages without user request.
