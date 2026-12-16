// Measures the motion layer in WKWebView — the engine the app actually
// ships on. Chromium numbers do not transfer: WebKit's layer promotion,
// backdrop-filter and will-change handling all differ, and a change that
// is free in Chromium can cost frames in WebKit.
//
// What it checks, per surface:
//   frames        — how many frames the page can paint in a second
//   p95           — the 95th percentile frame time (16.7ms is 60Hz)
//   appears       — how long after the click the surface is on screen
//   settle        — how long after the click the surface has stopped moving
//   layers        — how many elements keep a promoted compositor layer
//
// Usage: node scripts/verify-motion-webkit.mjs [--build]

import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'out', 'renderer');
const HARNESS = join(ROOT, 'scripts', 'motion-webkit-host.m');
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.wasm': 'application/wasm',
};

/* The state the app boots with: one workspace, one terminal. */
const STATE = {
  version: 1,
  profiles: [{ id: 'default', name: 'Default', workspaceIds: ['ws1'] }],
  activeProfileId: 'default',
  workspaces: [{ id: 'ws1', path: '/code/demo', name: 'demo' }],
  openTabs: [],
  activeWorkspaceId: 'ws1',
  shadow: {},
  prefs: { theme: 'dark', palette: 'default' },
  agents: [],
  plugins: [],
};

const STUB = `
(function () {
  window.__TAURI_INTERNALS__ = {
    invoke: async function (cmd) {
      var S = window.__STATE__;
      if (cmd === 'get_state' || cmd === 'prefs_update') return S;
      if (cmd === 'restore_tabs' || cmd === 'tab_restore') {
        return [{ id: 'pane-1', workspaceId: 'ws1', title: 'demo', cwd: '/code/demo' }];
      }
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|unlisten') return null;
      if (cmd === 'plugin_list') return [];
      if (cmd === 'plugin_safe_mode') return { safeMode: false, attempts: 0, requested: false };
      return null;
    },
    transformCallback: function (cb) { var id = Math.random(); window['_' + id] = cb; return id; },
    unregisterCallback: function () {},
    convertFileSrc: function (p) { return p; },
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: function () {} };

  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  /* Frame times across an interaction. */
  var frames = async function (action) {
    var times = [];
    var last = performance.now();
    var running = true;
    var tick = function () {
      var n = performance.now();
      times.push(n - last);
      last = n;
      if (running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    await action();
    running = false;
    times.sort(function (a, b) { return a - b; });
    var q = function (x) { return times.length ? times[Math.min(times.length - 1, Math.floor(times.length * x))] : 0; };
    return {
      p95: +q(0.95).toFixed(1),
      max: times.length ? +times[times.length - 1].toFixed(1) : 0,
      over25: times.filter(function (t) { return t > 25; }).length,
      n: times.length,
    };
  };

  /* When does an element first become visible? */
  var appears = function (sel) {
    return new Promise(function (resolve) {
      var t0 = performance.now();
      var poll = function () {
        var el = document.querySelector(sel);
        if (el) {
          var r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) { resolve(+(performance.now() - t0).toFixed(1)); return; }
        }
        if (performance.now() - t0 > 3000) { resolve(-1); return; }
        requestAnimationFrame(poll);
      };
      requestAnimationFrame(poll);
    });
  };

  /* When does an element stop moving? */
  var settles = function (sel) {
    return new Promise(function (resolve) {
      var t0 = performance.now();
      var poll = function () {
        var el = document.querySelector(sel);
        var anims = el && el.getAnimations ? el.getAnimations() : [];
        var running = anims.filter(function (a) { return a.playState === 'running'; });
        if (!running.length) { resolve(+(performance.now() - t0).toFixed(1)); return; }
        if (performance.now() - t0 > 3000) { resolve(-1); return; }
        requestAnimationFrame(poll);
      };
      requestAnimationFrame(poll);
    });
  };

  /* Elements that still hold a promoted compositor layer. A layer that is
     never demoted is composited on every frame of the app, including the
     frames the WebGL terminal repaints. */
  var promoted = function () {
    var out = [];
    var all = document.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var wc = getComputedStyle(all[i]).willChange;
      if (wc && wc !== 'auto') {
        var r = all[i].getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          out.push((all[i].className || '') + ' ' + wc);
        }
      }
    }
    return out;
  };

  window.__MEASURE__ = async function () {
    var out = { ua: navigator.userAgent };
    await wait(2500);
    out.terminals = document.querySelectorAll('.xterm').length;

    var folder = document.querySelector('.folder[data-ws]');
    if (folder) {
      var t = performance.now();
      folder.click();
      out.folderAppears = await appears('.workspace-child');
      out.folderSettle = await settles('.workspace-child');
      out.folderTotal = +(performance.now() - t).toFixed(1);
      await wait(500);
    }

    var t0 = performance.now();
    document.querySelector('.sidebar-gear').click();
    out.dialogAppears = await appears('.dialog');
    out.dialogSettle = await settles('.dialog');
    out.dialogTotal = +(performance.now() - t0).toFixed(1);
    await wait(700);

    var items = [].slice.call(document.querySelectorAll('.settings-menu .nav-item'));
    var kb = items.find(function (i) { return (i.textContent || '').includes('Keybindings'); });
    if (kb) {
      var t1 = performance.now();
      kb.click();
      out.sectionAppears = await appears('.settings-content > *');
      out.sectionSettle = await settles('.settings-content > *');
      out.sectionTotal = +(performance.now() - t1).toFixed(1);
      await wait(700);
    }

    out.promotedLayers = promoted();
    out.frames = await frames(async function () { await wait(800); });
    return out;
  };
})();
`;

function check(name, pass, detail) {
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name} — ${detail}`);
  return pass;
}

async function main() {
  if (!existsSync(OUT)) {
    console.error(`no build at ${OUT} — run "npm run build" first`);
    process.exit(1);
  }
  if (!existsSync(HARNESS)) {
    console.error(`missing ${HARNESS}`);
    process.exit(1);
  }

  /* The host is a tiny Objective-C program: WKWebView has no JavaScript API
     in the browser that can host it the way Playwright hosts Chromium. */
  const bin = join(tmpdir(), `bentomux-motion-host-${process.pid}`);
  try {
    execFileSync('clang', [
      '-fobjc-arc', '-framework', 'Cocoa', '-framework', 'WebKit',
      '-o', bin, HARNESS,
    ], { stdio: 'inherit' });
  } catch {
    console.error('could not build the WebKit host (needs clang and the macOS SDK)');
    process.exit(1);
  }

  const dir = await mkdtemp(join(tmpdir(), 'bentomux-motion-'));
  const stateFile = join(dir, 'state.json');
  const stubFile = join(dir, 'stub.js');
  await writeFile(stateFile, JSON.stringify(STATE));
  await writeFile(stubFile, STUB);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const rel = url.pathname === '/' ? 'index.html' : normalize(url.pathname.slice(1));
    try {
      const b = await readFile(join(OUT, rel));
      res.writeHead(200, { 'content-type': MIME[extname(rel)] || 'application/octet-stream' });
      res.end(b);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const outFile = join(dir, 'result.json');
  const proc = spawn(bin, [
    `http://127.0.0.1:${port}/`, outFile, stateFile, stubFile,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let buf = '';
  proc.stdout.on('data', d => { buf += d; });
  proc.stderr.on('data', d => { buf += d; });
  const timer = setTimeout(() => proc.kill('SIGKILL'), 120000);
  const code = await new Promise(r => proc.on('exit', r));
  clearTimeout(timer);
  server.close();
  rm(dir, { recursive: true, force: true });
  rm(bin, { force: true });

  if (code !== 0 || !buf.trim()) {
    console.error(`the WebKit host did not report: ${buf.slice(-500)}`);
    process.exit(1);
  }
  let r;
  try {
    r = JSON.parse(buf.trim().split('\n').pop());
  } catch {
    console.error(`could not read the result: ${buf.slice(-500)}`);
    process.exit(1);
  }
  if (r.error) {
    console.error(`the measurement failed: ${r.error}`);
    process.exit(1);
  }

  console.log(`engine: ${r.ua}\n`);

  const results = [];
  /* A surface must be visible quickly: the content is there, the motion is
     decoration on top of it. */
  results.push(check('the Settings dialog is on screen within 50ms',
    r.dialogAppears >= 0 && r.dialogAppears <= 50, `appears=${r.dialogAppears}ms`));
  results.push(check('the sidebar rows are on screen within 50ms',
    r.folderAppears >= 0 && r.folderAppears <= 50, `appears=${r.folderAppears}ms`));

  /* And it must stop moving quickly. This is the number a person feels as
     lag: a surface that is still sliding 200ms after the click is slow even
     when every frame was a clean 60fps. */
  results.push(check('the Settings dialog settles within 150ms',
    r.dialogSettle >= 0 && r.dialogSettle <= 150, `settle=${r.dialogSettle}ms`));
  results.push(check('the sidebar rows settle within 150ms',
    r.folderSettle >= 0 && r.folderSettle <= 150, `settle=${r.folderSettle}ms`));
  results.push(check('a Settings section settles within 150ms',
    r.sectionSettle >= 0 && r.sectionSettle <= 150, `settle=${r.sectionSettle}ms`));

  /* The frames themselves must be 60fps. */
  results.push(check('the frames stay inside the 60fps budget',
    r.frames && r.frames.p95 <= 20 && r.frames.over25 === 0,
    JSON.stringify(r.frames)));

  /* And no surface may keep a promoted compositor layer after it settles:
     a permanent layer is composited on every frame of the app, including
     the frames the WebGL terminal repaints. */
  results.push(check('no surface keeps a promoted layer after it settles',
    Array.isArray(r.promotedLayers) && r.promotedLayers.length === 0,
    JSON.stringify(r.promotedLayers)));

  const failed = results.filter(x => !x).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main();
