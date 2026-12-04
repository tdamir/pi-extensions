'use strict';
// Loaded with `node --require` in the Windows (node.exe) child of a WSL
// handoff. Scripts are usually written from the Linux side, so they contain
// Linux paths — `require('/mnt/d/.../lib.js')`, `require('puppeteer-core')`
// that only resolves from the skill's tree. Windows node cannot see those, so
// translate them here instead of forcing every caller to know about it.

const Module = require('module');
const path = require('path');
const fs = require('fs');

// WSL distro name for UNC fallbacks (env does not survive the WSL->Windows
// hop, so the handoff passes it as --hb-distro).
const di = process.argv.indexOf('--hb-distro');
if (di > -1 && process.argv[di + 1]) process.env.WSL_DISTRO_NAME = process.argv[di + 1];

function toWindowsId(request) {
  if (typeof request !== 'string' || request.startsWith('node:')) return request;
  const mnt = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(request);
  if (mnt) return mnt[1].toUpperCase() + ':/' + mnt[2].replace(/\\/g, '/');
  if (/^\/[a-zA-Z0-9._/-]+$/.test(request) && !request.startsWith('/proc') && !request.startsWith('/dev')) {
    // Linux-only absolute path (/tmp, /home, …): reachable from Windows as UNC.
    const distro = process.env.WSL_DISTRO_NAME || process.env.HB_WSL_DISTRO;
    if (distro) return '\\\\wsl.localhost\\' + distro + request.replace(/\\/g, '/');
  }
  return request;
}

const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  return resolve.call(this, toWindowsId(request), parent, ...rest);
};

// Let custom scripts anywhere on disk still resolve puppeteer-core from the
// package root (or this skill's own node_modules when installed standalone).
const extraPaths = [
  path.resolve(__dirname, '..', '..', 'node_modules'),   // <package>/node_modules
  path.resolve(__dirname, 'node_modules'),               // standalone
  path.resolve(__dirname, '..', 'node_modules'),
];
for (const p of extraPaths) {
  try { if (fs.existsSync(p) && !Module.globalPaths.includes(p)) Module.globalPaths.push(p); } catch (e) {}
}
