#!/usr/bin/env node
// Diagnose the browser environment in one call (run this first when
// launches fail, instead of probing Chrome/node paths by hand).
// Usage: node doctor.js [--no-test] [--json]
//   --no-test   only describe the environment, do not launch a browser
//   --json      machine-readable output
// Exit code 0 when a launch is expected to work (and the smoke test passed).
const { doctor } = require('./lib.js');

const has = n => process.argv.includes('--' + n);

doctor({ test: !has('no-test') }).then(r => {
  if (has('json')) console.log(JSON.stringify({ ok: r.ok, env: r.env, error: r.error ? String(r.error.message) : null }, null, 2));
  process.exit(r.ok ? 0 : 1);
}).catch(e => { console.error('FATAL', e && e.message || e); process.exit(2); });
