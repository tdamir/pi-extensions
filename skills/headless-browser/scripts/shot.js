#!/usr/bin/env node
// Screenshot a URL or local file with headless Chrome.
// Usage: node shot.js <url|file> [options]
//   --out <png>        output file (default shot.png; '-' or /dev/null = skip)
//   --no-shot          take no screenshot (just report page/console errors)
//   --width 1280 --height 800
//   --full             full-page screenshot
//   --waitfor <js>     waitForFunction expression (e.g. "window.APP!==undefined")
//   --wait <ms>        extra settle time after load (default 1000)
//   --timeout <ms>     goto timeout (default 60000)
//   --no-webgl         disable SwiftShader WebGL flags
//   --doctor           print environment/browser diagnostics + smoke test, then exit
// Prints collected page/console errors after the shot. Exit code 1 if errors.
// Under WSL with only a Windows browser available it reruns itself under node.exe.
const { launch, watchErrors, handoffToWindows, formatError, fileUrl, doctor, outPath, displayPath } = require('./lib.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = name => process.argv.includes('--' + name);

if (has('doctor')) { doctor().then(r => process.exit(r.ok ? 0 : 1)); return; }

const target = process.argv[2];
if (!target || target.startsWith('--')) { console.error('usage: shot.js <url|file> [--out f.png] [--no-shot] [--width N] [--height N] [--full] [--waitfor expr] [--wait ms] [--timeout ms] [--doctor]'); process.exit(2); }

const handoff = handoffToWindows({ positional: [2], pathOptions: ['out'] });
if (handoff) { if (handoff.error) { console.error(formatError(handoff.error)); process.exit(2); } process.exit(handoff.code); }

const url = fileUrl(target);
const out = has('no-shot') ? null : outPath(arg('out', 'shot.png'), 'shot.png');

(async () => {
  const browser = await launch({
    width: +arg('width', 1280), height: +arg('height', 800), webgl: !has('no-webgl'),
  });
  try {
    const page = await browser.newPage();
    const errs = watchErrors(page, []);
    await page.goto(url, { waitUntil: 'networkidle2', timeout: +arg('timeout', 60000) });
    const wf = arg('waitfor', null);
    if (wf) await page.waitForFunction(wf, { timeout: +arg('timeout', 60000) });
    await new Promise(r => setTimeout(r, +arg('wait', 1000)));
    if (out) { await page.screenshot({ path: out, fullPage: has('full') }); console.log('saved', displayPath(out)); }
    else console.log('screenshot skipped');
    if (errs.length) { console.log('ERRORS:\n' + errs.join('\n')); process.exitCode = 1; }
    else console.log('NO ERRORS');
  } finally { await browser.close(); }
})().catch(e => { console.error(formatError(e)); process.exit(2); });
