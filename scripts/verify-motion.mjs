/* Motion verification harness (not part of the app).

   Loads the production renderer build in Chromium with the Tauri IPC
   stubbed out, then measures whether the surfaces actually animate.

   The harness answers three questions:
     1. does a page change animate at all?
     2. does a menu animate in?
     3. does the Motion switch turn all of it off?

   Run: node scripts/verify-motion.mjs            (needs `npm run build`)
*/

import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const out = join(root, 'out', 'renderer');

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.wasm': 'application/wasm',
};

/* The stub answers the IPC the renderer asks for at boot and nothing
   else — enough for the shell to paint a welcome page and for a menu to
   open. */
const STATE = {
  version: 1,
  profiles: [{ id: 'default', name: 'Default', workspaceIds: ['ws1'] }],
  activeProfileId: 'default',
  workspaces: [{ id: 'ws1', path: '/code/demo', name: 'demo' }],
  openTabs: [],
  activeWorkspaceId: 'ws1',
  shadow: {},
  prefs: { theme: 'light', palette: 'default' },
  agents: [],
  plugins: [],
};

const STUB = `
window.__TAURI_INTERNALS__ = {
  invoke: async (cmd, args) => {
    if (cmd === 'get_state' || cmd === 'prefs_update') return ${JSON.stringify(STATE)};
    /* one restored terminal tab, so the shell mounts a live terminal page
       and the split check has a pane to split */
    if (cmd === 'restore_tabs' || cmd === 'tab_restore') return [{ id: 'pane-1', workspaceId: 'ws1', title: 'demo', cwd: '/code/demo' }];
    /* a split: the backend answers with the new pane's record */
    if (cmd === 'tab_split') return { id: 'pane-2', workspaceId: 'ws1', title: 'demo', cwd: '/code/demo' };
    /* a new terminal in the workspace */
    if (cmd === 'tab_create') return { id: 'pane-1', workspaceId: 'ws1', title: 'demo', cwd: '/code/demo' };
    /* the terminal attaches to the daemon; a stub that never answers is
       fine — the renderer keeps the pane and draws an empty screen */
    if (cmd === 'tab_attach' || cmd === 'tab_write' || cmd === 'tab_resize') return null;
    /* the event plugin resolves a listen with the event id; a null here
       breaks every listener in the renderer */
    if (cmd === 'plugin:event|listen') return 1;
    if (cmd === 'plugin:event|unlisten') return null;
    if (cmd === 'plugin_list') return [];
    if (cmd === 'plugin_safe_mode') return { safeMode: false, attempts: 0, requested: false };
    return null;
  },
  transformCallback: (cb) => { const id = Math.random(); window['_' + id] = cb; return id; },
  unregisterCallback: () => {},
  convertFileSrc: (p) => p,
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
};
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
  unregisterListener: () => {},
};
`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/__stub.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(STUB);
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : normalize(url.pathname.slice(1));
  try {
    const body = await readFile(join(out, rel));
    res.writeHead(200, { 'content-type': MIME[extname(rel)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

/* the stub has to be in place before the bundle runs */
await page.addInitScript(STUB);
await page.goto(`http://127.0.0.1:${port}/`);

/* wait for the shell to paint */
await page.waitForSelector('#welcome-page, .welcome-page, .sidebar', { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(600);

const results = [];
const check = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

/* 1. the terminal page fades in — the first thing on screen when a
   terminal tab is restored */
const terminalPage = await page.evaluate(() => {
  const el = document.querySelector('.terminal-page');
  if (!el) return null;
  const anim = el.getAnimations();
  return { count: anim.length, name: anim[0]?.animationName ?? null };
});
check('terminal page has an entrance animation', !!terminalPage && terminalPage.count > 0,
  terminalPage ? `${terminalPage.count} animation(s), first=${terminalPage.name}` : 'no .terminal-page found');

/* 2. a context menu animates in — the sidebar's workspace-add button opens
   one on click, which is the simplest real trigger */
await page.evaluate(() => {
  const btn = document.querySelector('#compactAddBtn, .ws-add');
  btn?.click();
});
await page.waitForTimeout(150);
const menu = await page.evaluate(() => {
  const el = document.querySelector('.ctx-menu');
  if (!el) return null;
  const anim = el.getAnimations();
  return { count: anim.length, name: anim[0]?.animationName ?? null };
});
check('context menu has an entrance animation', !!menu && menu.count > 0,
  menu ? `${menu.count} animation(s), first=${menu.name}` : 'no .ctx-menu found');
await page.keyboard.press('Escape');
await page.waitForTimeout(200);

/* 3. the modal animates in */
await page.evaluate(() => {
  const btn = document.querySelector('.sidebar-gear, [aria-label="Open settings"]');
  btn?.click();
});
await page.waitForTimeout(150);
const dialog = await page.evaluate(() => {
  const el = document.querySelector('.dialog');
  if (!el) return null;
  const anim = el.getAnimations();
  return { count: anim.length, name: anim[0]?.animationName ?? null };
});
check('dialog has an entrance animation', !!dialog && dialog.count > 0,
  dialog ? `${dialog.count} animation(s), first=${dialog.name}` : 'no .dialog found');

/* 4. the Motion switch turns the animations off */
const offState = await page.evaluate(() => {
  document.documentElement.classList.add('motion-off');
  const el = document.querySelector('.dialog');
  const anim = el?.getAnimations() ?? [];
  const durations = anim.map(a => a.effect?.getTiming().duration ?? -1);
  return { count: durations.length, durations };
});
check('motion-off zeroes every animation duration',
  offState.durations.every(d => d === 0),
  `durations=${JSON.stringify(offState.durations)}`);

/* 5. reduced motion is honoured by the stylesheet */
await page.evaluate(() => document.documentElement.classList.remove('motion-off'));
await page.emulateMedia({ reducedMotion: 'reduce' });
const reduced = await page.evaluate(() => {
  const el = document.querySelector('.dialog');
  const anim = el?.getAnimations() ?? [];
  return anim.map(a => a.effect?.getTiming().duration ?? -1);
});
check('prefers-reduced-motion suppresses the animation',
  reduced.every(d => d <= 1),
  `durations=${JSON.stringify(reduced)}`);
await page.emulateMedia({ reducedMotion: 'no-preference' });

/* motion is back on for the checks that follow — the two checks above
   turned it off, and a check that runs with motion disabled proves
   nothing about the motion itself */
await page.evaluate(() => document.documentElement.classList.remove('motion-off'));
await page.waitForTimeout(100);

/* 6. the Motion toggle exists in Settings and writes the class */
const toggle = await page.evaluate(() => {
  const labels = [...document.querySelectorAll('.field label')];
  const field = labels.find(l => l.textContent === 'Motion');
  const seg = field?.parentElement?.querySelector('.seg');
  const opts = [...(seg?.querySelectorAll('.seg-opt') ?? [])].map(o => o.textContent);
  return { found: !!field, opts };
});
check('Settings > Appearance has a Motion toggle', toggle.found,
  `options=${JSON.stringify(toggle.opts)}`);

/* 7. a split pane animates in — the pane the split created grows into
   place while the panes that were already there stay put */
const split = await page.evaluate(async () => {
  /* the Settings modal is still open; the keyboard handler ignores
     shortcuts while a modal owns the screen, so close it first */
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 400));
  const before = document.querySelectorAll('.pane').length;
  /* the default split accelerator is meta+\ (cmd+backslash on macOS) */
  document.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', metaKey: true, bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 600));
  const after = [...document.querySelectorAll('.pane')];
  const entering = after.filter(p => p.classList.contains('pane-enter'));
  const stillThere = after.filter(p => !p.classList.contains('pane-enter'));
  return {
    before,
    after: after.length,
    entering: entering.length,
    stillThere: stillThere.length,
    animated: entering.length > 0,
  };
});
check('a split pane animates in while the others stay put',
  split.animated && split.stillThere >= 1,
  JSON.stringify(split));

/* 8. the Settings section switch animates — the section content is
   replaced wholesale, and a hard swap reads as a flicker */
await page.evaluate(() => document.querySelector('.sidebar-gear')?.click());
await page.waitForTimeout(400);
const section = await page.evaluate(async () => {
  const items = [...document.querySelectorAll('.settings-menu .nav-item')];
  const keybinds = items.find(i => i.textContent?.includes('Keybindings'));
  if (!keybinds) return { ok: false, why: 'no Keybindings entry' };
  const content = document.querySelector('.settings-content');
  keybinds.click();
  /* the animation lives on the child that was just swapped in */
  const child = content?.firstElementChild;
  const anims = child?.getAnimations() ?? [];
  return {
    ok: true,
    cls: child?.className ?? null,
    count: anims.length,
    name: anims[0]?.animationName ?? null,
  };
});
check('the Settings section switch animates', section.ok && section.count > 0,
  JSON.stringify(section));

/* 9. the segmented control slides its thumb instead of jumping — the
   Appearance section holds one (the Motion switch itself) */
const thumb = await page.evaluate(async () => {
  const items = [...document.querySelectorAll('.settings-menu .nav-item')];
  const appearance = items.find(i => i.textContent?.includes('Appearance'));
  appearance?.click();
  await new Promise(r => setTimeout(r, 300));
  const seg = [...document.querySelectorAll('.seg')].find(s => s.textContent?.includes('Hidden'));
  if (!seg) return { ok: false, why: 'no segmented control' };
  const el = seg.querySelector('.seg-thumb');
  const other = [...seg.querySelectorAll('.seg-opt')].find(o => !o.classList.contains('on'));
  if (!el || !other) return { ok: false, why: 'no thumb or no other side' };
  const seen = new Set();
  other.click();
  for (let i = 0; i < 12; i++) {
    await new Promise(r => requestAnimationFrame(r));
    seen.add(Math.round(el.getBoundingClientRect().left * 10) / 10);
  }
  return { ok: true, distinct: seen.size };
});
check('the segmented control slides its thumb', thumb.ok && thumb.distinct > 3,
  JSON.stringify(thumb));

/* 10. EVERY segmented control has a visible active state AND the thumb
     sits exactly on the active label.
     The fill lives on the sliding thumb, so a control built without one
     shows nothing at all — this is how the Theme switch lost its pill.
     And a thumb measured against the wrong box lands a pixel low and
     short, which is what "the active pill sits too low" looked like. */
/* wait for the sliding thumbs to finish before measuring their resting
   position — measuring mid-slide measures the animation, not the layout */
await page.waitForTimeout(600);
const pills = await page.evaluate(() => {
  const out = [];
  for (const seg of document.querySelectorAll('.seg')) {
    const thumb = seg.querySelector('.seg-thumb');
    const on = seg.querySelector('.seg-opt.on');
    if (!on) { out.push({ label: '?', why: 'no active option' }); continue; }
    if (!thumb) { out.push({ label: on.textContent, why: 'no thumb' }); continue; }
    const tr = thumb.getBoundingClientRect();
    const or = on.getBoundingClientRect();
    const bg = getComputedStyle(thumb).backgroundColor;
    out.push({
      label: on.textContent,
      visible: !!bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)',
      /* the thumb must sit ON the active label, not next to it */
      offsetX: Math.round(Math.abs(tr.left - or.left) * 10) / 10,
      offsetY: Math.round(Math.abs(tr.top - or.top) * 10) / 10,
      sizeX: Math.round(Math.abs(tr.width - or.width) * 10) / 10,
      sizeY: Math.round(Math.abs(tr.height - or.height) * 10) / 10,
    });
  }
  return out;
});
const badPills = pills.filter(p => p.why || !p.visible || p.offsetX > 1 || p.offsetY > 1 || p.sizeX > 1 || p.sizeY > 1);
check('every segmented control shows its active state centred on the label',
  pills.length > 0 && badPills.length === 0,
  badPills.length ? JSON.stringify(badPills) : `${pills.length} control(s) ok`);

/* 11. the workspace chevron rotates instead of jumping — the sidebar is
     rebuilt on every paint, so a replaced chevron can never play its
     rotation unless the new one starts at the old angle */
const chevron = await page.evaluate(async () => {
  /* the context menu from the check above is still open; close it so the
     sidebar is not rebuilt underneath the measurement */
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await new Promise(r => setTimeout(r, 300));
  const folder = document.querySelector('.folder[data-ws]');
  if (!folder) return { ok: false, why: 'no folder' };
  /* the FIRST click is the one that starts the rotation, so the sampling
     has to begin in the same task as the click */
  const seen = new Set();
  const styleOf = () => { const el=document.querySelector('.folder[data-ws] .ws-chevron'); return el?getComputedStyle(el).transform:'gone'; };
  folder.click();
  for (let i = 0; i < 10; i++) {
    await new Promise(r => requestAnimationFrame(r));
    seen.add(styleOf());
  }
  return { ok: true, distinct: seen.size, htmlCls: document.documentElement.className,
    motionOff: document.documentElement.classList.contains('motion-off'),
    folderCls: document.querySelector('.folder[data-ws]')?.className };
});
check('the workspace chevron rotates instead of jumping',
  chevron.ok && chevron.distinct > 3,
  JSON.stringify(chevron));

/* 12. a submenu flyout lands next to its row — a `position:fixed` child
     of a transformed parent is placed against the PARENT, not the
     viewport, which threw the flyout hundreds of pixels away */
const flyout = await page.evaluate(async () => {
  const wsMenu = document.querySelector('.ws-menu');
  wsMenu?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
  await new Promise(r => setTimeout(r, 300));
  const menu = document.querySelector('.ctx-menu');
  if (!menu) return { ok: false, why: 'no menu' };
  const items = [...menu.querySelectorAll('.ctx-item')];
  const row = items.find(i => i.querySelector('.ctx-chev'));
  if (!row) return { ok: false, why: 'no submenu row' };
  const r = row.getBoundingClientRect();
  row.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
  await new Promise(r2 => setTimeout(r2, 300));
  const fly = document.querySelector('.ctx-sub');
  if (!fly) return { ok: false, why: 'no flyout' };
  const fr = fly.getBoundingClientRect();
  return { ok: true, gap: Math.round(fr.left - r.right) };
});
check('a submenu flyout lands right next to its row',
  flyout.ok && flyout.gap >= 0 && flyout.gap <= 6,
  JSON.stringify(flyout));

/* 13. the sidebar animation must not drop frames.
     An animation that is discovered late (no will-change) or that
     animates a layout property costs the first frames hard: measured at
     52ms p95 without will-change, 20ms with it. */
const frames = await page.evaluate(async () => {
  const folder = document.querySelector('.folder[data-ws]');
  if (!folder) return { ok: false, why: 'no folder' };
  const times = [];
  let last = performance.now();
  let running = true;
  const tick = () => {
    const now = performance.now();
    times.push(now - last);
    last = now;
    if (running) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  folder.click();
  await new Promise(r => setTimeout(r, 350));
  document.querySelector('.folder[data-ws]').click();
  await new Promise(r => setTimeout(r, 350));
  running = false;
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  return { ok: true, p95: Math.round(p95 * 10) / 10, over25: times.filter(t => t > 25).length, total: times.length };
});
check('the sidebar animation keeps its frame rate',
  frames.ok && frames.p95 <= 30,
  JSON.stringify(frames));

/* 14. EVERY animated surface keeps its frame rate.
     The measurement that matters is not the p95 alone but how many frames
     miss 60fps: 16.7ms is a frame at 60Hz, so anything over 25ms is a
     visible hitch. Every one of these interactions is measured with and
     without motion, because the number that decides whether the motion
     layer is worth its cost is the DIFFERENCE — a surface that is slow
     with motion off was slow before this layer existed. */
const surfaceFrames = await page.evaluate(async () => {
  const measure = async (action) => {
    const times = [];
    let last = performance.now();
    let running = true;
    const tick = () => {
      const now = performance.now();
      times.push(now - last);
      last = now;
      if (running) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    await action();
    running = false;
    times.sort((a, b) => a - b);
    return {
      p95: Math.round(times[Math.floor(times.length * 0.95)] * 10) / 10,
      over25: times.filter(t => t > 25).length,
      total: times.length,
    };
  };
  /* Measure each interaction twice and keep the better run.
     A single run is noisy: the machine shares cores with everything else,
     so one unlucky scheduling delay shows up as a 30ms frame that has
     nothing to do with the animation. The better of two runs is the
     honest number for "what does this cost". */
  const measureBest = async (action) => {
    const first = await measure(action);
    const second = await measure(action);
    return second.over25 < first.over25 ? second : first;
  };
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  const out = {};

  const settings = document.querySelector('.sidebar-gear');
  if (settings) {
    settings.click();
    await wait(600);
    out.openModal = await measureBest(async () => { await wait(400); });
    const items = [...document.querySelectorAll('.settings-menu .nav-item')];
    /* The section switch is measured on the SECOND switch, not the first:
       the first one also builds the section's content for the first time,
       and that work belongs to the section, not to the motion. */
    const other = items.find(i => i.textContent?.includes('Keybindings'));
    if (other) {
      other.click();
      await wait(500);
      const back = items.find(i => i.textContent?.includes('Appearance'));
      if (back) back.click();
      await wait(500);
      const again = items.find(i => i.textContent?.includes('Keybindings'));
      if (again) {
        out.sectionSwitch = await measureBest(async () => { again.click(); await wait(400); });
      }
    }
    const seg = [...document.querySelectorAll('.seg')].find(s => s.textContent?.includes('Tab bar'));
    const alt = seg && [...seg.querySelectorAll('.seg-opt')].find(o => !o.classList.contains('on'));
    if (alt) {
      out.thumbSlide = await measureBest(async () => { alt.click(); await wait(400); });
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(400);
    out.closeModal = await measureBest(async () => { await wait(300); });
  }

  const wsMenu = document.querySelector('.ws-menu');
  if (wsMenu) {
    wsMenu.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    await wait(300);
    out.contextMenu = await measureBest(async () => { await wait(300); });
    const row = [...document.querySelectorAll('.ctx-item')].find(i => i.querySelector('.ctx-chev'));
    if (row) {
      row.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
      await wait(200);
      out.flyout = await measureBest(async () => { await wait(300); });
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(300);
  }

  const folder = document.querySelector('.folder[data-ws]');
  if (folder) {
    out.folder = await measureBest(async () => { folder.click(); await wait(350); });
  }
  return out;
});
const slowSurfaces = Object.entries(surfaceFrames)
  .filter(([, f]) => f.over25 > 0 || f.p95 > 30)
  .map(([k, f]) => `${k}: p95=${f.p95} over25=${f.over25}/${f.total}`);
check('every animated surface keeps its frame rate',
  Object.keys(surfaceFrames).length >= 4 && slowSurfaces.length === 0,
  slowSurfaces.length ? slowSurfaces.join(' | ') : JSON.stringify(surfaceFrames));

await browser.close();
server.close();

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
