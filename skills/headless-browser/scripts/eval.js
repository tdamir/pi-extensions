#!/usr/bin/env node
// Evaluate JavaScript in a headless Chrome page and print the JSON result.
// Usage: node eval.js <url|file> --js "<expr>" [options]
//   --js <code>            expression OR statement list (may be async; last
//                          expression is returned; use `return x` in bodies)
//   --jsfile <path>        evaluate the contents of a JS file instead
//   --waitfor <js>         waitForFunction condition before evaluating
//   --wait <ms>            settle time after load (default 1000)
//   --timeout <ms>         goto timeout (default 60000)
//   --width N --height N --dpr N
//   --console              report all console output, not just errors
//   --seed <json|k=v;k=v>  pre-fill localStorage before page scripts run
//   --connect <auto|url>   reuse a running browser (see serve.js) instead of launching one
//   --doctor               print environment/browser diagnostics + smoke test, then exit
// Prints "RESULT: <json>" then collected page/console errors. Exit 1 on page errors.
// Under WSL with only a Windows browser available it reruns itself under node.exe.
const fs = require('fs');
const {
  openBrowser, watchErrors, handoffToWindows, formatError, fileUrl, doctor,
  evaluateUser, waitFnSource, seedStorage,
} = require('./lib.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = name => process.argv.includes('--' + name);

if (has('doctor')) { doctor().then(r => process.exit(r.ok ? 0 : 1)); return; }

const target = process.argv[2];
if (!target || target.startsWith('--')) { console.error('usage: eval.js <url|file> --js "code" | --jsfile f.js [--waitfor expr] [--wait ms] [--width N] [--height N] [--dpr N] [--console] [--seed k=v;..] [--connect auto|url] [--doctor]'); process.exit(2); }

const handoff = handoffToWindows({ positional: [2], pathOptions: ['jsfile'] });
if (handoff) { if (handoff.error) { console.error(formatError(handoff.error)); process.exit(2); } process.exit(handoff.code); }

const url = fileUrl(target);
const expr = arg('jsfile', null) ? fs.readFileSync(arg('jsfile'), 'utf8') : arg('js', 'document.title');
const width = +arg('width', 1280), height = +arg('height', 800), dpr = +arg('dpr', 1);

(async () => {
  const browser = await openBrowser({ width, height, dpr, connect: arg('connect', null) });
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
    const result = await evaluateUser(page, expr);
    console.log('RESULT: ' + JSON.stringify(result, null, 2));
    if (info.length) console.log('CONSOLE:\n' + info.join('\n'));
    if (errs.length) { console.log('ERRORS:\n' + errs.join('\n')); process.exitCode = 1; }
    else console.log('NO ERRORS');
  } finally { await browser.close(); }
})().catch(e => { console.error(formatError(e)); process.exit(2); });
