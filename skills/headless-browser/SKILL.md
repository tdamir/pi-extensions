---
name: headless-browser
description: Run headless Chrome/Edge via puppeteer-core (installed with this package, or bundled in this skill's node_modules when installed standalone) to take screenshots, evaluate page JavaScript, sample pixels of saved screenshots, or drive scripted UI interactions (click/type/keys/scroll/drag). Use when you need to screenshot a local HTML file or web page, verify rendered output or WebGL scenes, inspect the DOM, collect console/page errors, or automate a browser flow without downloading a browser. Works from Windows, macOS, Linux and WSL (under WSL it reruns itself under node.exe automatically). DO NOT USE FOR interactive human-in-the-loop browsing (use browser-tools instead).
compatibility: Requires Google Chrome or Microsoft Edge installed (override with CHROME_PATH env var). Node.js on PATH. Windows, macOS, Linux. Under WSL a Windows browser is driven through node.exe (installed on the Windows side); or install chromium inside the distro to stay Linux-native.
---

# Headless browser (puppeteer-core)

All scripts live in `scripts/` relative to this skill directory and
`require('puppeteer-core')` — when installed as part of the pi-extensions
package it comes from the package root's `node_modules`; run them with plain
`node`. Browser is auto-detected (Chrome → Edge → chromium);
set `CHROME_PATH` to force a specific binary.

Always use the absolute skill directory you were given (the `<location>` of
this file) — never a remembered path from an earlier session; the install
location moves between dev checkout and `~/.pi/agent/skills`.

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

`scripts/shot.js <url|file> [options]` — prints `saved <abs-path>` plus any
page/console/network errors (exit code 1 if errors occurred).

- `--out f.png` (default shot.png; `-` or `/dev/null` writes no file), `--no-shot`
- `--width N --height N --dpr N`, `--full` (full page)
- `--waitfor "window.APP!==undefined"` — waitForFunction (expression or `stmt; stmt` list)
- `--wait <ms>` — settle delay after load (default 1000; raise for animations/WebGL)
- `--timeout <ms>` — goto timeout (default 60000)
- `--no-webgl` — drop SwiftShader flags if not needed
- `--check` — also print screenshot pixel stats (`pixels: uniq=… lumaMean=…`) and
  a `WARN: screenshot looks blank/uniform` line when nothing visible rendered
- `--console` — report all console output under `CONSOLE:` (does not affect exit code)
- `--seed 'k=v;k2=v2'` or JSON — pre-fill localStorage before page scripts run
- `--connect auto|http://127.0.0.1:PORT` — reuse a running browser instead of
  launching one (see "Reuse a browser" below)
- `--doctor` — same output as `doctor.js`

WebGL works headless: the launcher adds `--use-gl=angle --use-angle=swiftshader
--enable-unsafe-swiftshader`, plus flags that disable background throttling so
`requestAnimationFrame` keeps running. Screenshots additionally wait for two
animation frames, so a page that paints on rAF is captured after it actually
painted. For apps that render on demand (only on invalidate), prefer calling
their own frame/render hook via eval.js instead of relying on time-based waits.

## Inspect a saved screenshot (pixels)

`scripts/pixel.js <png> [options]` — analyze an existing PNG (e.g. a screenshot
shot.js saved earlier) without writing a puppeteer script or a vision call.
Prints `file <path> size WxH` plus the requested measurements:

- (no mode) — render sanity stats + `WARN: image looks blank/uniform`:
  `pixels: uniq=… lumaMean=… lumaStd=… lumaRange=…`
- `--points "x,y;x,y"` — exact RGB per pixel → `POINTS: [{"x","y","rgb"}]`
- `--rows --color "#c7e0ee|255,0,0" [--tol 40]` — rows containing pixels near a
  color, with per-row match count / x-range / avg color → `ROWS: [...]` (finds
  where a band, sprite or UI element actually landed)
- `--hist [N]` — top N dominant colors → `HIST: [{"color","n"}]`
- `--step N` sampling stride (default 2), `--connect auto|url`, `--doctor`

Exit 2 on a missing/undecodable file; coordinates are raw image pixels (account
for `--dpr` yourself: image px = css px × dpr).

```bash
node "<skill-dir>/scripts/pixel.js" workspace/shot.png                       # did it render?
node "<skill-dir>/scripts/pixel.js" workspace/shot.png --points "640,400"   # color under a point
node "<skill-dir>/scripts/pixel.js" workspace/shot.png --rows --color "#80c038" --tol 30
```

## Evaluate JavaScript

`scripts/eval.js <url|file> --js "<code>"` — prints `RESULT: <json>` + errors.
`--js` accepts an **expression** (`document.title`, async OK:
`"await fetch('/api').then(r=>r.json())"`) **or a statement list**
(`"const a=init(); a.score+1"` returns the last expression; plain bodies may
use `return x`). Use `--jsfile probe.js` for longer probes (same rules — the
file's statements run, last expression is returned).
Handy for DOM assertions: `--js "getComputedStyle(document.querySelector('#x')).color"`.
Same `--width/--height/--dpr/--waitfor/--wait/--console/--seed/--connect` flags as shot.js.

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
  { "select": { "selector": "select#lang", "value": "de" } },
  { "dblclick": "#icon" },
  { "hover": "#menu" },
  { "dragTo": { "from": "#card", "to": "#trash", "steps": 12 } },
  { "keys": "Control+Shift+P" },
  { "waitFrames": 3 },
  { "eval": "document.title" },
  { "screenshot": "after.png" }
]
```

Supported steps: `wait`, `waitFrames`, `waitForFunction`, `waitForSelector`,
`waitForNetworkIdle`, `click`, `dblclick`, `hover`, `focus`, `clickText`
(visible element containing text), `type`, `select`, `keys` (puppeteer key
names, an array to hold several, `Mod+Key`/`Control+Shift+P` chords),
`keyDown`/`keyUp` (hold a key — for games/continuous input), `scroll`,
`move`/`down`/`up` (mouse drag), `dragTo` (selectors or `{x,y}`, smooth via
`steps`), `eval` (expression or statement list; logged as `STEP n EVAL:`),
`screenshot` (`"-"` or `/dev/null` skips the file; names resolve relative to
the actions file). Any step may set `"continueOnError": true` (or pass
`--on-error continue`) so a failed probe logs `STEP n error (continued):`
instead of aborting the script. Each run ends with a final screenshot and an
error report. Same `--dpr/--console/--seed/--connect` flags as shot.js.

## Reuse a browser across calls (fast iteration)

Launching Chrome costs 3–5 s per call. When you will take many
screenshots/probes of the same app (benchmark loops, edit→shot→review
cycles), start one daemon and pass `--connect auto` to every call:

```bash
node "<skill-dir>/scripts/serve.js" --port 43700 &      # keep-alive headless Chrome
node "<skill-dir>/scripts/shot.js" app.html --out s1.png --connect auto
node "<skill-dir>/scripts/eval.js" app.html --js "score" --connect auto
node "<skill-dir>/scripts/serve.js" --status             # alive?
node "<skill-dir>/scripts/serve.js" --stop               # cleanup (also auto-exits after --max-age minutes, default 120)
```

`--connect` never kills the shared browser (calls only disconnect). The daemon
and caller must be in the same world for `auto` discovery (both Windows or
both Linux); from WSL to a Windows-side daemon pass the explicit URL.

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

For anything these don't cover, write a one-off script and start with:

```js
const { launch, watchErrors, puppeteer } = require('<skill-dir>/scripts/lib.js');
const b = await launch({ width: 1280, height: 800 });       // WSL handoff included
const page = await b.newPage();
const errs = watchErrors(page, []);
await page.goto(require('<skill-dir>/scripts/lib.js').fileUrl('app.html'));
await page.keyboard.down('Shift');                           // hold keys, drive game loops, …
await b.close();
console.log(errs.length ? errs : 'NO ERRORS');
```

Never `require('puppeteer-core')` directly from your script — it breaks from
arbitrary cwd and across the WSL handoff; take `puppeteer` from `lib.js`.

`lib.js` exposes `launch(opts)` (viewport, SwiftShader + anti-throttling args,
`opts.executablePath`, `opts.userDataDir`, `opts.webgl:false`, `opts.dpr`,
plus the WSL handoff), `openBrowser(opts)` (`opts.connect` for the daemon),
`watchErrors(page, bag, {console, info})`, `evaluateUser(page, code)`,
`waitFnSource(code)`, `settleFrames(page, {frames})`, `analyzePixels(browser, b64)` +
`looksBlank(stats)`, `seedStorage(page, seed)`, `doctor()`, `formatError(err)`,
`fileUrl(target)`, `nativePath(p)`, `windowsPath(p)`, `posixToWindows(p)`,
`windowsToPosix(p)`, `findBrowser()`, `findWindowsNode()`, `describeEnv()`,
`isWsl()`, `outPath(v)`, `normalizeOutPath(p)` and `displayPath(p)`.

## Recipes

- **Game/animation shot:** `{ "keyDown": "ArrowUp" }`, `{"waitFrames": 30}`,
  `{ "keyUp": "ArrowUp" }`, `{ "screenshot": "action.png" }` via interact.js —
  or in shot.js `--waitfor "frames>100" --wait 2000 --check`.
- **"Did it actually render?"** `shot.js page.html --check` → the `pixels:`
  line + blank WARN, `NO ERRORS` text for clean loads; save the PNG then send
  it to analyze_image using the **absolute path printed after `saved`**. For a
  PNG saved earlier, use `pixel.js shot.png` (stats) / `--points` / `--rows`
  instead of writing your own canvas-readback script.
- **App has no ready flag:** while authoring, expose one (`window.APP={ready:true}`
  at the end of init) and shot with `--waitfor "window.APP.ready"` — much
  faster and more reliable than `--wait 4000`.
- **Assert DOM/state:** `eval.js app.html --js "const g=window.game; {score:g.score, fps:g.fps}"`.
- **Multi-state review in one call:** one interact.js with several
  `{"screenshot": "state-N.png"}` steps beats N shot.js invocations.

## Tips

- **Exit code 1 means "page errors were found", not "tool broken"** — the
  report is still printed. Don't end `&&` chains on these scripts when a
  reported page error is acceptable: use `;` separators or `... || true`.
- Always pass `--waitfor` for apps with async init (module loaders, WASM) —
  `networkidle2` alone can fire before the app is ready.
- Screenshots of animating pages: add `--wait 2000+` so first paint/layout settles.
- File paths are auto-converted to `file:///` URLs; pass Windows or POSIX paths.
  On native Windows, a Git-Bash-style `--out /tmp/x.png` is remapped to the
  real OS temp dir (it would otherwise land on `<cwd-drive>:\tmp`).
- Errors print the resolved browser, node, user-data-dir and "plan" plus hints —
  read those lines before probing Chrome/node paths by hand.
- Never point these scripts at authenticated sessions or private pages without user request.
