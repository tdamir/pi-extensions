#!/usr/bin/env node
// Screenshot a URL or local file with headless Chrome.
// Usage: node shot.js <url|file> [options]
//   --out <png>        output file (default shot.png; '-' or /dev/null = skip)
//   --no-shot          take no screenshot (just report page/console errors)
//   --width 1280 --height 800 --dpr 1
//   --full             full-page screenshot
//   --waitfor <js>     waitForFunction expression or statement list
//   --wait <ms>        extra settle time after load (default 1000)
//   --timeout <ms>     goto timeout (default 60000)
//   --no-webgl         disable SwiftShader WebGL flags
//   --check            also verify the screenshot is not blank/uniform (WARN line)
//   --console          report all console output, not just errors
//   --seed <json|k=v;k=v>  pre-fill localStorage before page scripts run
//   --connect <auto|url>   reuse a running browser (see serve.js) instead of launching one
//   --doctor           print environment/browser diagnostics + smoke test, then exit
// Prints collected page/console errors after the shot. Exit code 1 if errors.
// Under WSL with only a Windows browser available it reruns itself under node.exe.
const fs = require('fs');
const path = require('path');
const {
  openBrowser, watchErrors, handoffToWindows, formatError, fileUrl, doctor,
  outPath, displayPath, normalizeOutPath, waitFnSource, settleFrames,
  analyzePixels, looksBlank, seedStorage,
} = require('./lib.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = name => process.argv.includes('--' + name);

if (has('doctor')) { doctor().then(r => process.exit(r.ok ? 0 : 1)); return; }

const target = process.argv[2];
if (!target || target.startsWith('--')) { console.error('usage: shot.js <url|file> [--out f.png] [--no-shot] [--width N] [--height N] [--dpr N] [--full] [--waitfor expr] [--wait ms] [--timeout ms] [--check] [--console] [--seed k=v;..] [--connect auto|url] [--doctor]'); process.exit(2); }

const handoff = handoffToWindows({ positional: [2], pathOptions: ['out'] });
if (handoff) { if (handoff.error) { console.error(formatError(handoff.error)); process.exit(2); } process.exit(handoff.code); }

const url = fileUrl(target);
const out = has('no-shot') ? null : outPath(normalizeOutPath(arg('out', 'shot.png')), 'shot.png');
const width = +arg('width', 1280), height = +arg('height', 800), dpr = +arg('dpr', 1);

(async () => {
  const browser = await openBrowser({
    width, height, dpr, webgl: !has('no-webgl'), connect: arg('connect', null),
  });
  try {
    const page = await browser.newPage();
    try { await page.setViewport({ width, height, deviceScaleFactor: dpr }); } catch (e) {}
    const info = [];
    const errs = watchErrors(page, [], { console: has('console'), info });
    if (arg('seed', null)) await seedStorage(page, arg('seed'));
    await page.goto(url, { waitUntil: 'networkidle2', timeout: +arg('timeout', 60000) });
    const wf = arg('waitfor', null);
    if (wf) await page.waitForFunction(waitFnSource(wf), { timeout: +arg('timeout', 60000) });
    await new Promise(r => setTimeout(r, +arg('wait', 1000)));
    await settleFrames(page, { frames: 2 });
    if (info.length) console.log('CONSOLE:\n' + info.join('\n'));
    if (out) {
      let stats = null;
      if (has('check')) {
        const b64 = await page.screenshot({ encoding: 'base64', fullPage: has('full') });
        fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
        fs.writeFileSync(out, Buffer.from(b64, 'base64'));
        try { stats = await analyzePixels(browser, b64); } catch (e) {}
      } else {
        await page.screenshot({ path: out, fullPage: has('full') });
      }
      console.log('saved', displayPath(path.resolve(out)));
      if (stats) console.log('pixels: uniq=' + stats.uniq + ' lumaMean=' + stats.lumaMean + ' lumaRange=' + stats.lumaRange +
        (looksBlank(stats) ? '  WARN: screenshot looks blank/uniform — the scene may not have rendered (raise --wait, add --waitfor, or check WebGL)' : ''));
    } else console.log('screenshot skipped');
    if (errs.length) { console.log('ERRORS:\n' + errs.join('\n')); process.exitCode = 1; }
    else console.log('NO ERRORS');
  } finally { await browser.close(); }
})().catch(e => { console.error(formatError(e)); process.exit(2); });
