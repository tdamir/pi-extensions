#!/usr/bin/env node
// Inspect an existing PNG (e.g. a screenshot saved earlier by shot.js) without
// a vision round-trip — replaces hand-written scan-png/sample-png scripts.
// Usage: node pixel.js <png> [options]   (no mode = blank/render stats)
//   --points "x,y;x,y"    exact RGB at each pixel -> POINTS: [{"x","y","rgb"}]
//   --rows --color c --tol N
//                         row scan: rows containing pixels near --color,
//                         per-row match count / x-range / avg color -> ROWS:
//   --hist [N]            top N color buckets (default 10)              -> HIST:
//   --step N              row/hist sampling stride in px (default 2)
//   --connect auto|url    reuse a running browser (serve.js) instead of launching one
//   --doctor              environment/browser diagnostics, then exit
// Color: #rgb, #rrggbb, "r,g,b". Exit 2 on missing/undecodable file, 0 otherwise.
// Under WSL with only a Windows browser available it reruns itself under node.exe.
const fs = require('fs');
const path = require('path');
const {
  openBrowser, handoffToWindows, formatError, doctor, displayPath, normalizeOutPath, looksBlank,
} = require('./lib.js');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = name => process.argv.includes('--' + name);

if (has('doctor')) { doctor().then(r => process.exit(r.ok ? 0 : 1)); return; }

const target = process.argv[2];
if (!target || target.startsWith('--')) { console.error('usage: pixel.js <png> [--points "x,y;…"] [--rows --color c [--tol N]] [--hist [N]] [--step N] [--connect auto|url]'); process.exit(2); }

const handoff = handoffToWindows({ positional: [2] });
if (handoff) { if (handoff.error) { console.error(formatError(handoff.error)); process.exit(2); } process.exit(handoff.code); }

const file = path.resolve(normalizeOutPath(target));
if (!fs.existsSync(file)) { console.error('FATAL no such image file: ' + displayPath(file)); process.exit(2); }
const b64 = fs.readFileSync(file).toString('base64');

function parseColor(c) {
  if (!c) return null;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c).trim());
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h.split('').map(x => x + x).join('');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const parts = String(c).split(',').map(x => parseInt(x, 10));
  return parts.length === 3 && parts.every(Number.isFinite) ? parts : null;
}

const color = parseColor(arg('color', null));
if (has('rows') && !color) { console.error('FATAL --rows needs --color (e.g. --color "#c7e0ee" --tol 30)'); process.exit(2); }
const modes = {
  points: has('points') ? String(arg('points')).split(';').map(s => s.split(',').map(Number)).filter(p => p.length === 2 && p.every(Number.isFinite)) : null,
  rows: has('rows') ? { color, tol: +arg('tol', 40) } : null,
  hist: has('hist') ? (+arg('hist', 10) || 10) : null,
};
const step = Math.max(1, +arg('step', 2));

(async () => {
  const browser = await openBrowser({ connect: arg('connect', null) });
  try {
    const page = await browser.newPage();
    await page.goto('about:blank');
    const out = await page.evaluate(async (src, modes, step) => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('png decode failed — not a PNG/image file?')); img.src = 'data:image/png;base64,' + src; });
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
      const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0);
      const hex = ([r, gg, b]) => '#' + [r, gg, b].map(v => v.toString(16).padStart(2, '0')).join('');
      const R = {};
      R.size = [img.width, img.height];
      if (modes.points) {
        R.points = modes.points.map(([x, y]) => {
          const xi = Math.max(0, Math.min(img.width - 1, Math.round(x))), yi = Math.max(0, Math.min(img.height - 1, Math.round(y)));
          const d = g.getImageData(xi, yi, 1, 1).data;
          return { x: xi, y: yi, rgb: [d[0], d[1], d[2]] };
        });
      }
      if (modes.rows || modes.hist || (!modes.points)) {
        // one full readback, sampled by stride, serves rows/hist/stats
        const rows = [], cols = Math.ceil(img.width / step);
        const counts = {}; let total = 0, sum = 0, sq = 0, min = 255, max = 0;
        for (let y = 0; y < img.height; y += step) {
          const d = g.getImageData(0, y, img.width, 1).data;
          let n = 0, xMin = 1e9, xMax = -1, cr = 0, cg = 0, cb = 0;
          for (let x = 0; x < img.width; x += step) {
            const i = x * 4, r = d[i], gg = d[i + 1], b = d[i + 2];
            const luma = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
            total++; sum += luma; sq += luma * luma; if (luma < min) min = luma; if (luma > max) max = luma;
            const key = ((r >> 4) << 8) | ((gg >> 4) << 4) | (b >> 4);
            counts[key] = (counts[key] || 0) + 1;
            if (modes.rows) {
              const [tr, tg, tb] = modes.rows.color;
              if (Math.abs(r - tr) <= modes.rows.tol && Math.abs(gg - tg) <= modes.rows.tol && Math.abs(b - tb) <= modes.rows.tol) {
                n++; if (x < xMin) xMin = x; if (x > xMax) xMax = x; cr += r; cg += gg; cb += b;
              }
            }
          }
          if (modes.rows && n > 0) rows.push({ rowY: y, n, xMin, xMax, avg: [Math.round(cr / n), Math.round(cg / n), Math.round(cb / n)] });
        }
        const mean = sum / total;
        R.stats = { uniq: Object.keys(counts).length, lumaMean: Math.round(mean), lumaStd: Math.round(Math.sqrt(Math.max(0, sq / total - mean * mean))), lumaRange: Math.round(max - min) };
        if (modes.rows) R.rows = rows;
        if (modes.hist) {
          R.hist = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, modes.hist)
            .map(([k, n]) => ({ color: hex([(+k >> 8 & 15) * 17, (+k >> 4 & 15) * 17, (+k & 15) * 17]), n }));
        }
      }
      return R;
    }, b64, modes, step);

    console.log('file', displayPath(file), 'size', out.size.join('x'));
    if (out.points) console.log('POINTS:', JSON.stringify(out.points));
    if (out.rows) {
      console.log('ROWS:', JSON.stringify(out.rows));
      if (!out.rows.length) console.log('  (no pixels near the requested color)');
    }
    if (out.hist) console.log('HIST:', JSON.stringify(out.hist));
    if (out.stats) {
      console.log('pixels: uniq=' + out.stats.uniq + ' lumaMean=' + out.stats.lumaMean + ' lumaStd=' + out.stats.lumaStd + ' lumaRange=' + out.stats.lumaRange +
        (looksBlank(out.stats) ? '  WARN: image looks blank/uniform' : ''));
    }
  } finally { await browser.close(); }
})().catch(e => { console.error(formatError(e)); process.exit(2); });
