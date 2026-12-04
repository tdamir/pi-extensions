#!/usr/bin/env node
// Keep one headless Chrome alive so repeated shot.js / eval.js / interact.js
// calls can reuse it instead of paying ~3-5 s of browser startup per call.
//
// Start (background it in your shell):   node serve.js [--port N] [--max-age 120]
// Reuse:                                 node shot.js app.html --connect auto
// Stop:                                  node serve.js --stop      Status: --status
//
// The daemon writes a small port file (hb-server.json) into the OS temp dir;
// `--connect auto` finds it when the caller runs in the same world (both
// Windows, or both Linux). From WSL to a Windows-side daemon just pass the
// explicit URL — the skill scripts rerun under node.exe and reach it.
// The daemon self-exits after --max-age minutes (default 120) so an abandoned
// daemon never lingers forever.
const fs = require('fs');
const { launch, formatError, SERVER_PORT_FILE } = require('./lib.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = name => process.argv.includes('--' + name);

const PORT_FILE = SERVER_PORT_FILE();

function readInfo() { try { return JSON.parse(fs.readFileSync(PORT_FILE, 'utf8')); } catch (e) { return null; } }

async function main() {
  if (has('status')) {
    const info = readInfo();
    if (!info) { console.log('no hb serve daemon (' + PORT_FILE + ')'); return 0; }
    let alive = false;
    try {
      const r = await fetch(info.browserURL + '/json/version', { signal: AbortSignal.timeout(3000) });
      alive = r.ok;
    } catch (e) {}
    console.log(JSON.stringify(Object.assign({ alive }, info), null, 2));
    return alive ? 0 : 1;
  }

  if (has('stop')) {
    const info = readInfo();
    if (!info) { console.log('no hb serve daemon to stop'); return 0; }
    try {
      const puppeteer = require('puppeteer-core');
      const b = await puppeteer.connect({ browserURL: info.browserURL });
      await b.close();                                     // real close, not disconnect
    } catch (e) {
      try { process.kill(info.pid); } catch (e2) {}        // fall back: kill by pid
    }
    try { fs.rmSync(PORT_FILE, { force: true }); } catch (e) {}
    console.log('stopped hb serve daemon');
    return 0;
  }

  const info = readInfo();
  if (info) {
    try {
      const r = await fetch(info.browserURL + '/json/version', { signal: AbortSignal.timeout(2000) });
      if (r.ok) { console.log('hb serve already running: ' + info.browserURL + ' (pid ' + info.pid + ')'); return 0; }
    } catch (e) {}
    try { fs.rmSync(PORT_FILE, { force: true }); } catch (e) {}   // stale file
  }

  const port = arg('port', '0');
  const maxAgeMin = +arg('max-age', 120);
  const browser = await launch({
    width: +arg('width', 1280), height: +arg('height', 800),
    args: ['--remote-debugging-port=' + port],
  });
  const ws = browser.wsEndpoint();                       // ws://127.0.0.1:PORT/devtools/browser/<id>
  const m = /^ws:\/\/([^/]+)/.exec(ws) || [];
  const browserURL = 'http://' + (m[1] || '127.0.0.1:0');
  const record = { browserURL, wsEndpoint: ws, pid: process.pid, started: new Date().toISOString() };
  fs.writeFileSync(PORT_FILE, JSON.stringify(record, null, 2));

  const shutdown = async code => {
    try { fs.rmSync(PORT_FILE, { force: true }); } catch (e) {}
    try { await browser.close(); } catch (e) {}
    process.exit(code);
  };
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  browser.on('disconnected', () => shutdown(0));   // browser crashed or closed via --stop
  setTimeout(() => { console.log('hb serve: max-age reached, exiting'); shutdown(0); }, maxAgeMin * 60000);
  process.on('exit', () => { try { fs.rmSync(PORT_FILE, { force: true }); } catch (e) {} });

  console.log('hb serve: ' + browserURL + '  (pid ' + process.pid + ', max-age ' + maxAgeMin + 'm)');
  console.log('hb serve: reuse with  node "<skill-dir>/scripts/shot.js" <url> --connect auto');
  console.log('hb serve: stop with   node serve.js --stop');
  // Keep the process alive; the browser child keeps the event loop busy too.
  setInterval(() => {}, 1 << 30);
  return 0;
}

main().then(c => { if (c) process.exit(c); }).catch(e => { console.error(formatError(e)); process.exit(2); });
