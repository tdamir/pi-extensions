#!/usr/bin/env node
// Drive a page with a small JSON action script in headless Chrome.
// Usage: node interact.js <url|file> --script actions.json [--out final.png] [--no-shot] [--width N] [--height N] [--dpr N] [--wait ms]
// actions.json = array of steps, each one of:
//   { "wait": 500 }                                   { "waitFrames": 3 }
//   { "waitForFunction": "window.foo!==undefined", "timeout": 10000 }
//   { "waitForSelector": "#toast", "timeout": 5000 }
//   { "waitForNetworkIdle": true, "idleTime": 300 }
//   { "click": "#btn" }      { "dblclick": "#btn" }    { "hover": "#menu" }   { "focus": "#inp" }
//   { "clickText": "Submit" }        (click element whose text contains this)
//   { "type": { "selector": "#email", "text": "a@b.c", "clear": true } }
//   { "select": { "selector": "select#x", "value": "v" } }
//   { "keys": "Space" }              (puppeteer key name; array holds several;
//                                     chords: "Control+a", "Mod+C", "Control+Shift+P")
//   { "keyDown": "Shift" }           (hold a key down ...)
//   { "keyUp": "Shift" }             (... and release it; for hold-style games)
//   { "scroll": { "x": 0, "y": 800 } }
//   { "move": { "x": 100, "y": 200 } }   { "down": true }   { "up": true }
//   { "dragTo": { "from": "#a", "to": "#b", "steps": 12 } }   (selectors or {x,y})
//   { "eval": "document.title" }     (logged as STEP n EVAL: result; may be a
//                                     statement list, last expression returned)
//   { "screenshot": "step3.png" }    ("-" or /dev/null skips the file)
// Any step may add "continueOnError": true to log-and-continue instead of aborting;
// --on-error continue makes that the default for all steps.
// After all steps: screenshot to --out (default interact-final.png) + error report.
// Under WSL with only a Windows browser available it reruns itself under node.exe.
const path = require('path');
const fs = require('fs');
const {
  openBrowser, watchErrors, handoffToWindows, formatError, fileUrl, doctor,
  outPath, displayPath, normalizeOutPath, evaluateUser, waitFnSource,
  settleFrames, seedStorage,
} = require('./lib.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = name => process.argv.includes('--' + name);

if (has('doctor')) { doctor().then(r => process.exit(r.ok ? 0 : 1)); return; }

const target = process.argv[2];
if (!target || target.startsWith('--')) { console.error('usage: interact.js <url|file> --script actions.json [--out f.png] [--no-shot] [--width N] [--height N] [--dpr N] [--wait ms] [--on-error stop|continue] [--console] [--seed k=v;..] [--connect auto|url] [--doctor]'); process.exit(2); }

const handoff = handoffToWindows({ positional: [2], pathOptions: ['script', 'out'] });
if (handoff) { if (handoff.error) { console.error(formatError(handoff.error)); process.exit(2); } process.exit(handoff.code); }

const url = fileUrl(target);
const steps = JSON.parse(fs.readFileSync(arg('script', 'actions.json'), 'utf8'));
// Screenshot names inside the script resolve against the caller's directory,
// not whatever cwd the browser process happens to have.
const shotBase = path.dirname(path.resolve(arg('script', 'actions.json')));
const width = +arg('width', 1280), height = +arg('height', 800), dpr = +arg('dpr', 1);
const onErrorContinue = arg('on-error', 'stop') === 'continue';

// Resolve a drag endpoint: CSS selector -> element center, or {x,y}.
async function dragPoint(page, t) {
  if (t && typeof t === 'object' && t.x !== undefined && t.y !== undefined) return { x: t.x, y: t.y };
  const sel = typeof t === 'string' ? t : (t && t.selector);
  if (!sel) throw new Error('dragTo needs a selector or {x,y}: ' + JSON.stringify(t));
  return page.$eval(sel, e => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
}

(async () => {
  const browser = await openBrowser({ width, height, dpr, connect: arg('connect', null) });
  try {
    const page = await browser.newPage();
    try { await page.setViewport({ width, height, deviceScaleFactor: dpr }); } catch (e) {}
    const info = [];
    const errs = watchErrors(page, [], { console: has('console'), info });
    if (arg('seed', null)) await seedStorage(page, arg('seed'));
    await page.goto(url, { waitUntil: 'networkidle2', timeout: +arg('timeout', 60000) });

    const mod = k => (k === 'Mod' ? (process.platform === 'darwin' ? 'Meta' : 'Control') : k);
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      const soft = s.continueOnError === true || onErrorContinue;
      try {
        if (s.wait) await new Promise(r => setTimeout(r, s.wait));
        else if (s.waitFrames) await settleFrames(page, { frames: s.waitFrames, timeoutMs: s.timeout || 10000 });
        else if (s.waitForFunction) await page.waitForFunction(waitFnSource(s.waitForFunction), { timeout: s.timeout || 10000 });
        else if (s.waitForSelector) await page.waitForSelector(s.waitForSelector, { timeout: s.timeout || 10000 });
        else if (s.waitForNetworkIdle) await page.waitForNetworkIdle({ idleTime: s.idleTime || 300, timeout: s.timeout || 10000 });
        else if (s.click) await page.click(s.click);
        else if (s.dblclick) {
          // A single down/up with clickCount:2 does not reliably fire dblclick;
          // dispatch a 1-then-2 click sequence on the element center.
          const c = await dragPoint(page, s.dblclick);
          await page.mouse.move(c.x, c.y);
          await page.mouse.down({ clickCount: 1 }); await page.mouse.up({ clickCount: 1 });
          await page.mouse.down({ clickCount: 2 }); await page.mouse.up({ clickCount: 2 });
        }
        else if (s.hover) await page.hover(s.hover);
        else if (s.focus) await page.focus(s.focus);
        else if (s.clickText) await page.evaluate(t => {
          const el = [...document.querySelectorAll('button,a,[role=button],li,div,span')]
            .find(e => e.textContent.trim().includes(t) && e.offsetParent !== null);
          if (!el) throw new Error('clickText not found: ' + t);
          el.click();
        }, s.clickText);
        else if (s.type) {
          if (s.type.clear !== false) await page.$eval(s.type.selector, e => { e.value = ''; });
          await page.type(s.type.selector, s.type.text, { delay: s.type.delay || 0 });
        }
        else if (s.select) await page.select(s.select.selector, ...[].concat(s.select.value));
        else if (s.keys) {
          for (const k of [].concat(s.keys)) {
            if (k.includes('+')) {
              const parts = k.split('+'), key = parts.pop(), mods = parts.map(mod);
              for (const m of mods) await page.keyboard.down(m);
              await page.keyboard.press(key);
              for (const m of mods.reverse()) await page.keyboard.up(m);
            } else await page.keyboard.press(k);
          }
        }
        else if (s.keyDown) await page.keyboard.down(s.keyDown);
        else if (s.keyUp) await page.keyboard.up(s.keyUp);
        else if (s.scroll) await page.evaluate((x, y) => window.scrollBy(x, y), s.scroll.x || 0, s.scroll.y || 0);
        else if (s.move) await page.mouse.move(s.move.x, s.move.y);
        else if (s.down) await page.mouse.down();
        else if (s.up) await page.mouse.up();
        else if (s.dragTo) {
          const a = await dragPoint(page, s.dragTo.from), b = await dragPoint(page, s.dragTo.to);
          await page.mouse.move(a.x, a.y);
          await page.mouse.down();
          await page.mouse.move(b.x, b.y, { steps: s.dragTo.steps || 12 });
          await page.mouse.up();
        }
        else if (s.eval) console.log(`STEP ${i} EVAL:`, JSON.stringify(await evaluateUser(page, s.eval)));
        else if (s.screenshot) {
          const p = outPath(normalizeOutPath(s.screenshot));
          if (p) {
            const abs = path.isAbsolute(p) ? p : path.resolve(shotBase, p);
            fs.mkdirSync(path.dirname(abs), { recursive: true });
            await page.screenshot({ path: abs, fullPage: !!s.fullPage });
            console.log('STEP', i, 'saved', displayPath(abs));
          }
        }
        else console.log('STEP', i, 'unknown:', JSON.stringify(s));
      } catch (e) {
        const msg = String((e && e.message) || e).split('\n')[0];
        if (soft) console.log('STEP', i, 'error (continued):', msg);
        else throw e;
      }
    }
    await new Promise(r => setTimeout(r, +arg('wait', 300)));
    await settleFrames(page, { frames: 1 });
    const out = has('no-shot') ? null : outPath(normalizeOutPath(arg('out', 'interact-final.png')), 'interact-final.png');
    if (out) { await page.screenshot({ path: out }); console.log('saved', displayPath(path.resolve(out))); }
    else console.log('screenshot skipped');
    if (info.length) console.log('CONSOLE:\n' + info.join('\n'));
    if (errs.length) { console.log('ERRORS:\n' + errs.join('\n')); process.exitCode = 1; }
    else console.log('NO ERRORS');
  } finally { await browser.close(); }
})().catch(e => { console.error(formatError(e)); process.exit(2); });
