/* ============================================================
   Bentomux — calm desktop for AI agent runtime workspaces.
   Entry point: root render, content dispatch, shell wiring, boot.
   ============================================================ */

import '../styles.css';
import { $, $$, h, markup } from './dom';
import { rel, abs } from './time';
import { ui, type Route, type TabEntry } from './state';
import { db, setDb, branches, runtime, activity } from './store';
import { registerRenderers, render, repaintContent, noteMountedPage, pageKey, pageIsMounted, currentPageKey } from './render';
import { renderTabs, activate, stepHistory, registerRestoredTab, closeFocusedPaneOrTab } from './views/tabs';
import { openAddWorkspaceMenu, renderSidebar, patchPaneStatuses, toggleGitPanel, closeRailFlyout } from './views/sidebar';
import { welcomePage, disposeWidgets } from './views/welcome';
import {
  initTerminalEvents,
  terminalPage,
  applyTerminalFont,
  applyTerminalTheme,
  clearTerminalSelections,
  seedPaneRatios,
  parkTerminalPage,
  setRemoteHeldPanes,
} from './views/terminal';
import { initKeyboard } from './keyboard';
import { applyMotionPref, replay } from './motion';
import { refreshChangesPill, startPillHeartbeat } from './views/gitPanel';
import { initAgentEvents } from './views/agent-events';
import { ensureNotifyPermission } from './notify-permission';
import { initAutoUpdate, updateStatus, onUpdateChange } from './updates';
import { topbarEntries, tabRenderer, modalRenderer } from './plugin/registry';
import { openPluginTab } from './views/tabs';
import { openModal, currentModal } from './components/modal';
import { installTooltips } from './components/tooltip';
import { initPlugins, ensureActive, pluginAssetUrl, onPluginsChanged, bindHost, onTeardown } from './plugin/loader';
import { contributionIcon, contributionLabel } from './plugin/icons';
import { IC, icon } from './icons';
import api from '../preload/bentomux';
import { getCurrentWindow } from '@tauri-apps/api/window';
document.documentElement.classList.toggle('macos', /Mac/.test(navigator.platform));
/* Windows and Linux run frameless (their platform-specific Tauri configs)
   and share the app's window buttons. macOS keeps its native traffic lights. */
document.documentElement.classList.toggle('windows', /Win/.test(navigator.platform));
document.documentElement.classList.toggle('linux', /Linux/.test(navigator.platform));

const stopTooltips = installTooltips();
window.addEventListener('pagehide', stopTooltips, { once: true });
if (import.meta.hot) import.meta.hot.dispose(() => {
  window.removeEventListener('pagehide', stopTooltips);
  stopTooltips();
});

/* Suppress native browser context menu everywhere except inside
   .terminal-page which wires its own contextmenu handler.
   Installed once for the life of the window and never torn down — there is
   only ever one document, and a second handler would double-preventDefault. */
document.addEventListener('contextmenu', e => {
  if (!(e.target as Element).closest('.terminal-page')) e.preventDefault();
});

/* window-level drag listeners, replaced (not stacked) on every wire */
let windowDrag = new AbortController();

const MIN_SIDEBAR_WIDTH = 248;
const MAX_SIDEBAR_RATIO = 0.5;

import { CUSTOM_KEYS, DEFAULT_CUSTOM_PALETTE, PALETTES } from '../shared/types';
import { applyAppearanceEffects } from './appearance-effects';

/* ---------------- render root ---------------- */

const CUSTOM_VARS = { bg: '--c-bg', ink: '--c-ink', accent: '--c-accent' } as const;

function applyPaletteClass(palette: string | undefined): void {
  const root = document.documentElement;
  for (const p of PALETTES) root.classList.remove('palette-' + p);
  /* the custom palette is three source colors on the root; the stylesheet
     derives every other token from them */
  const custom = palette === 'custom' ? (db.prefs.customPalette || DEFAULT_CUSTOM_PALETTE) : null;
  for (const k of CUSTOM_KEYS) {
    if (custom) root.style.setProperty(CUSTOM_VARS[k], custom[k]);
    else root.style.removeProperty(CUSTOM_VARS[k]);
  }
  if (palette && palette !== 'default') root.classList.add('palette-' + palette);
}

/* settings calls this after editing a custom color, so the app repaints
   without going through a full render() on every picker drag */
export function applyPalette(): void {
  applyPaletteClass(db.prefs.palette);
  /* the terminal reads its palette from the computed CSS tokens; live terminals
     must follow along even when the repaint skips a full render() (color pickers) */
  applyTerminalTheme();
}

function applyFontPrefs(): void {
  const root = document.documentElement;
  if (db.prefs.font) root.style.setProperty('--term-font', db.prefs.font);
  else root.style.removeProperty('--term-font');
  if (db.prefs.fontSize) root.style.setProperty('--term-font-size', db.prefs.fontSize + 'px');
  else root.style.removeProperty('--term-font-size');
}

/* ---------------- zone background images ----------------
   Maps prefs.backgrounds onto the --bg-<zone>-* CSS vars styles.css consumes.
   Image files are fetched once per name and kept as blob URLs (img-src blob:
   is CSP-allowed); the cache revokes anything the current prefs no longer
   reference. */

const BG_ZONES = ['sidebar', 'topbar', 'content', 'terminal'] as const;
type BgZone = (typeof BG_ZONES)[number];

const bgUrls = new Map<string, string>();
const bgLoading = new Map<string, Promise<string | null>>();

/* cached blob URL for a background file name; null when it cannot load */
export function backgroundImageUrl(name: string): Promise<string | null> {
  const cached = bgUrls.get(name);
  if (cached) return Promise.resolve(cached);
  let inflight = bgLoading.get(name);
  if (!inflight) {
    inflight = api.backgroundRead(name).then(({ mime, data }) => {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      bgUrls.set(name, url);
      return url;
    }).catch(e => {
      console.error(`[backgrounds] could not load \`${name}\``, e);
      return null;
    }).finally(() => {
      bgLoading.delete(name);
    });
    bgLoading.set(name, inflight);
  }
  return inflight;
}

function setBgVars(zone: BgZone, spec: import('../shared/types').BackgroundSpec | undefined, url: string | null): void {
  const style = document.documentElement.style;
  const p = `--bg-${zone}`;
  if (!spec?.image || !url) {
    style.setProperty(`${p}-image`, 'none');
    style.setProperty(`${p}-dim`, '0');
    return;
  }
  const fit = spec.fit ?? 'cover';
  style.setProperty(`${p}-image`, `url("${url}")`);
  style.setProperty(`${p}-size`, fit === 'tile' ? 'auto' : fit);
  style.setProperty(`${p}-repeat`, fit === 'tile' ? 'repeat' : 'no-repeat');
  style.setProperty(`${p}-pos`, `${spec.position?.x ?? 50}% ${spec.position?.y ?? 50}%`);
  style.setProperty(`${p}-opacity`, String(spec.opacity ?? 1));
  style.setProperty(`${p}-blur`, `${spec.blur ?? 0}px`);
  style.setProperty(`${p}-dim`, String(spec.dim ?? 0));
  style.setProperty(`${p}-scale`, String((spec.scale ?? 100) / 100));
}

let bgApplySeq = 0;

export async function applyBackgrounds(): Promise<void> {
  const seq = ++bgApplySeq;
  const bgs = db.prefs.backgrounds ?? {};
  const urls: Partial<Record<BgZone, string | null>> = {};
  for (const zone of BG_ZONES) {
    const spec = bgs[zone];
    if (!spec?.image) continue;
    urls[zone] = await backgroundImageUrl(spec.image);
    if (seq !== bgApplySeq) return; /* a newer apply superseded this one */
  }
  for (const zone of BG_ZONES) {
    setBgVars(zone, bgs[zone], urls[zone] ?? null);
  }
  /* the classes gate the CSS that must follow the image (transparent page
     backgrounds, visible-behind dock/footer) */
  const panesWereClear = document.documentElement.classList.contains('bg-content')
    || document.documentElement.classList.contains('bg-terminal');
  for (const zone of BG_ZONES) {
    document.documentElement.classList.toggle('bg-' + zone, !!bgs[zone]?.image);
  }
  const panesAreClear = document.documentElement.classList.contains('bg-content')
    || document.documentElement.classList.contains('bg-terminal');
  /* xterm needs a theme swap when the canvas behind its text changes:
     either wallpaper (workspace or terminal) makes the pane transparent */
  if (panesWereClear !== panesAreClear) applyTerminalTheme();
  /* revoke blobs the current prefs no longer reference */
  const referenced = new Set(BG_ZONES.map(z => bgs[z]?.image).filter((v): v is string => !!v));
  for (const [name, url] of bgUrls) {
    if (!referenced.has(name)) {
      URL.revokeObjectURL(url);
      bgUrls.delete(name);
    }
  }
}

/* The titlebar tab strip is a shell pref, not a page: hiding it only swaps a
   body class, so the same helper serves boot and the Settings toggle. */
export function applyTabStripPref(): void {
  document.body.classList.toggle('tabstrip-hidden', db.prefs.hideTabStrip === true);
}

function applyShellPrefs(): void {
  document.documentElement.style.setProperty('--sidebar-width', (db.prefs.sidebarWidth || MIN_SIDEBAR_WIDTH) + 'px');
  document.title = 'Bentomux';
  document.body.classList.toggle('pane-hidden', db.prefs.paneHidden === true);
  applyTabStripPref();
  applyMotionPref(db.prefs.motion);
  document.body.classList.toggle('git-panel-open', ui.gitPanelOpen);
  document.documentElement.classList.toggle('dark', resolveTheme() === 'dark');
  /* the glyph is painted from the class above, so it has to be repainted
     wherever the class is set — paintStaticIcons() runs before this and would
     otherwise leave the boot glyph showing the wrong theme */
  paintThemeGlyph();
  applyPaletteClass(db.prefs.palette);
  applyAppearanceEffects(db.prefs.appearanceEffects);
  applyFontPrefs();
  void applyBackgrounds();
  $('#sidebar').classList.toggle('open', ui.sidebarOpen);
  $('#scrim').classList.toggle('show', ui.sidebarOpen);
}

function renderRoot(): void {
  applyShellPrefs();
  renderSidebar();
  renderTabs();
  /* A terminal page owns live xterm hosts. Rebuilding it detaches and
     re-appends every one of them, which loses keyboard focus, scroll position
     and IME composition — for a repaint that may only have moved a tab in the
     strip. Leave a mounted terminal page alone unless the route or its pane
     tree changed; every other view is stateless enough to rebuild. */
  const sameTerminalPage = ui.route.view === 'terminal' && pageIsMounted(ui.route);
  if (!sameTerminalPage) renderContentInner(ui.route);
}

function findTerminalEntry(route: Route): TabEntry | undefined {
  if (route.view !== 'terminal') return undefined;
  return ui.tabs.find(t => t.route.view === 'terminal' && (t.route === route || t.route.tabId === route.tabId));
}

function renderContentInner(route: Route): void {
  /* was a different page on screen before this repaint? A page change is the
     moment the motion layer animates; a repaint of the same page (a rename, a
     status tick) must not re-animate, or the whole view would flicker. */
  const pageChanged = currentPageKey() !== pageKey(route);
  noteMountedPage(route);
  /* detach live panes before the innerHTML = '' below orphans them */
  parkTerminalPage();
  const c = $('#content');
  const body = $('#tabbody');
  c.classList.remove('full');
  c.classList.remove('fullbleed');

  if (route.view === 'terminal') {
    const entry = findTerminalEntry(route);
    const exists = !!entry || db.openTabs.some(t => t.id === route.tabId);
    c.classList.add('full');
    body.innerHTML = '';
    const start = entry && entry.route.view === 'terminal' ? (entry.tree ?? entry.route.tabId) : route.tabId;
    const result = terminalPage(start);
    const page = exists ? result : h('div', { class: 'page' }, h('p', {}, 'Terminal not found.'));
    body.append(page);
    /* the terminal fades rather than lifts: a transform on an ancestor of the
       xterm canvas scales the glyphs, which reads as blur on a terminal */
    if (pageChanged) replay(page, 'page-enter-fade');
  } else if (route.view === 'welcome') {
    body.innerHTML = '';
    const page = welcomePage();
    body.append(page);
    /* The welcome page is the app's dashboard and the first thing a new
       user sees, so it always arrives with motion — including on the
       rebuilds a plugin registry change triggers. The other pages only
       animate when the route actually changed: a repaint of the same
       page (a theme switch) must not re-animate, or the whole view
       would flicker. */
    replay(page, 'page-enter');
  } else if (route.view === 'agents') {
    ui.route = { view: 'welcome' };
    body.innerHTML = '';
    const page = welcomePage();
    body.append(page);
    replay(page, 'page-enter');
  } else if (route.view === 'agentDetail') {
    /* the agent detail page is a drill-down most sessions never reach, so its
       module (and the resource editors it pulls in) loads on first open */
    body.innerHTML = '';
    body.append(h('div', { class: 'page' }, h('p', {}, 'Loading agent…')));
    const wanted = pageKey(route);
    void import('./views/agents').then(m => {
      if (pageKey(ui.route) !== wanted) return;
      body.innerHTML = '';
      const page = m.agentDetailPage(route.agentId, route.tab);
      body.append(page);
      if (pageChanged) replay(page, 'page-enter');
    });
  } else if (route.view === 'diff') {
    /* shiki (core + grammars, ~1.3 MB) loads lazily with the diff view —
       never part of first paint. Plain loading text holds the slot. */
    c.classList.add('fullbleed');
    body.innerHTML = '';
    body.append(h('div', { class: 'page' }, h('p', {}, 'Loading diff…')));
    void import('./views/diff').then(m => {
      if (ui.route.view !== 'diff' || ui.route.workspaceId !== route.workspaceId || ui.route.path !== route.path || !!ui.route.staged !== !!route.staged) return;
      body.innerHTML = '';
      const page = m.diffPage(route.workspaceId, route.path, route.staged);
      body.append(page);
      if (pageChanged) replay(page, 'page-enter');
    });
  } else if (route.view === 'commit') {
    c.classList.add('fullbleed');
    body.innerHTML = '';
    body.append(h('div', { class: 'page' }, h('p', {}, 'Loading commit…')));
    void import('./views/commit').then(m => {
      if (ui.route.view !== 'commit') return;
      body.innerHTML = '';
      const page = m.commitPage(route.workspaceId, route.oid, route.short);
      body.append(page);
      if (pageChanged) replay(page, 'page-enter');
    });
  } else if (route.view === 'plugin') {
    /* a plugin tab renders into a host element it is given. The renderer is
       looked up fresh each paint: the plugin may have been reloaded since the
       tab was opened, and an updated renderer must win. */
    body.innerHTML = '';
    const render = tabRenderer(route.pluginId, route.tabId);
    if (!render) {
      /* the owning plugin is gone or disabled — a tab that cannot render
         says so rather than showing an empty page */
      body.append(h('div', { class: 'page' },
        h('p', {}, `The plugin that provided this tab is no longer active.`)));
    } else {
      const host = h('div', { class: 'page plugin-tab-page' });
      body.append(host);
      void ensureActive(route.pluginId).then(() => {
        const live = tabRenderer(route.pluginId, route.tabId);
        if (!live) return;
        try {
          const cleanup = live(host);
          if (typeof cleanup === 'function') registerPluginViewCleanup(route.pluginId, cleanup);
        } catch (e) {
          console.error(`[plugin:${route.pluginId}] tab \`${route.tabId}\` threw`, e);
          host.textContent = 'This plugin tab failed to render.';
        }
      });
    }
  } else {
    body.innerHTML = '';
    body.append(h('div', { class: 'page' }, h('p', {}, 'Unknown view.')));
  }
}

/* Plugin view cleanups are keyed by plugin so a plugin that is disabled or
   reloaded releases its mounted UI even while its tab stays open. */
const pluginViewCleanups = new Map<string, Array<() => void>>();

function registerPluginViewCleanup(pluginId: string, cleanup: () => void): void {
  const list = pluginViewCleanups.get(pluginId) ?? [];
  list.push(cleanup);
  pluginViewCleanups.set(pluginId, list);
}

/**
 * Render a plugin-declared modal into the app's own modal root.
 *
 * Uses the existing openModal so a plugin modal gets the same overlay, focus
 * handling, and Escape behaviour as every built-in one — a plugin should not
 * be able to produce a dialog that looks or behaves differently.
 */
export function openPluginModalInApp(pluginId: string, modalId: string, title: string): boolean {
  const render = modalRenderer(pluginId, modalId);
  if (!render) return false;
  const host = h('div', { class: 'plugin-modal-body' });
  const modal = openModal({ title, body: host });
  try {
    const cleanup = render(host);
    if (typeof cleanup === 'function') {
      modal.overlay.addEventListener('plugin:closed', () => cleanup(), { once: true });
      /* openModal's own close removes the overlay; observe removal so the
         cleanup runs however the modal was dismissed */
      const observer = new MutationObserver(() => {
        if (!document.body.contains(modal.overlay)) {
          cleanup();
          observer.disconnect();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  } catch (e) {
    console.error(`[plugin:${pluginId}] modal \`${modalId}\` threw`, e);
    host.textContent = 'This dialog failed to render.';
  }
  return true;
}

export function disposePluginViews(pluginId?: string): void {
  const ids = pluginId ? [pluginId] : [...pluginViewCleanups.keys()];
  for (const id of ids) {
    for (const cleanup of pluginViewCleanups.get(id)?.splice(0) ?? []) {
      try {
        cleanup();
      } catch (e) {
        console.error(`[plugin:${id}] view cleanup threw`, e);
      }
    }
    pluginViewCleanups.delete(id);
  }
}

/* ---------------- app bar wiring ---------------- */

/* The shell's static buttons ship as empty elements in index.html and get
   their glyph here, from the one icon set the whole app draws from. Doing it
   at boot instead of in the markup keeps index.html free of hand-written SVG
   that drifts from `icons.ts`. */
const STATIC_GLYPHS: Array<[string, () => string]> = [
  ['#paneTopBtn', () => icon('pane', 15)],
  ['#backTopBtn', () => icon('back', 14)],
  /* forward is the same chevron as the submenu affordance, mirrored */
  ['#redoTopBtn', () => icon('chev', 14)],
  ['#backBtn', () => icon('back', 14)],
  ['#redoBtn', () => icon('chev', 14)],
  ['#compactAddBtn', () => icon('folderPlus', 16)],
  ['#winMinBtn', () => icon('minus', 12)],
  ['#winCloseBtn', () => icon('close', 12)],
];

function paintStaticIcons(): void {
  for (const [sel, svg] of STATIC_GLYPHS) {
    const el = $(sel);
    if (el) el.innerHTML = svg();
  }
  paintThemeGlyph();
}

/* the theme button shows the mode it switches to, so it repaints on toggle */
function paintThemeGlyph(): void {
  const el = $('#themeBtn');
  if (!el) return;
  const dark = document.documentElement.classList.contains('dark');
  el.innerHTML = icon(dark ? 'sun' : 'moon', 14);
}

function togglePaneHidden(): void {
  clearTerminalSelections();
  /* the rail flyout is a body-level popover, so the stylesheet hiding the rail
     cannot take it down with the sidebar; expanding the sidebar ends it here */
  closeRailFlyout();
  db.prefs.paneHidden = !(db.prefs.paneHidden === true);
  void api.setPrefs({ paneHidden: db.prefs.paneHidden });
  document.body.classList.toggle('pane-hidden', db.prefs.paneHidden === true);
  /* the compact rail only exists while the sidebar is minimized, and its
     buttons are built by renderSidebar() — the CSS alone cannot fill it */
  renderSidebar();
}

function wirePaneToggle(): void {
  $('#paneBtn').addEventListener('click', togglePaneHidden);
  $('#paneTopBtn').addEventListener('click', togglePaneHidden);
  $('#compactAddBtn').addEventListener('click', e => openAddWorkspaceMenu(e.currentTarget as HTMLElement));
}

function wireHistory(): void {
  $('#backBtn').addEventListener('click', () => stepHistory(-1));
  $('#redoBtn').addEventListener('click', () => stepHistory(1));
  $('#backTopBtn').addEventListener('click', () => stepHistory(-1));
  $('#redoTopBtn').addEventListener('click', () => stepHistory(1));
}

function wireScrim(): void {
  $('#scrim').addEventListener('pointerdown', () => { ui.sidebarOpen = false; render(); });
}

/* Resolve actual dark/light from pref, falling back to OS for 'system'/undefined */
export function resolveTheme(): 'light' | 'dark' {
  if (db.prefs.theme === 'dark') return 'dark';
  if (db.prefs.theme === 'light') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function toggleTheme(): void {
  /* flip away from the theme actually on screen, not from the stored pref: with
     the default 'system' pref the stored value is not a theme at all, so the
     old form could write back the mode already in use and the first click did
     nothing (the icon looked one step behind until the second click) */
  db.prefs.theme = resolveTheme() === 'dark' ? 'light' : 'dark';
  void api.setPrefs({ theme: db.prefs.theme });
  applyTheme();
}

export function setThemeMode(mode: 'light' | 'dark' | 'system'): void {
  if (db.prefs.theme === mode) return;
  db.prefs.theme = mode;
  void api.setPrefs({ theme: mode });
  applyTheme();
}

/* Every theme change lands here. The class alone only recolours the CSS
   chrome: xterm paints its cells from the theme object it was created with,
   not from the tokens, so a pane keeps the old background and ink until
   applyTerminalTheme() hands it the new palette — which used to happen only
   when the page was rebuilt (a split, a tab switch). */
export function applyTheme(): void {
  const html = document.documentElement;
  const dark = resolveTheme() === 'dark';
  if (html.classList.contains('dark') !== dark) startThemeFade();
  html.classList.toggle('dark', dark);
  paintThemeGlyph();
  applyTerminalTheme();
  repaintContent();
}

/* How long the stylesheet cross-fades a theme switch; the class has to outlive
   the longest transition so nothing is still animating when it is removed. */
const THEME_FADE_MS = 300;
let themeFadeTimer: number | null = null;

/* The colour tokens are plain custom properties and a custom property is not
   animatable, so the fade lives on the properties that consume them (see the
   `.theme-fade` block in styles/00-base.css). Adding the class and the `dark`
   flip in the same task would give the browser one style recalc instead of
   two, and a transition needs two — hence the forced layout below. */
function startThemeFade(): void {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const html = document.documentElement;
  html.classList.add('theme-fade');
  void html.offsetHeight;
  if (themeFadeTimer != null) clearTimeout(themeFadeTimer);
  themeFadeTimer = window.setTimeout(() => {
    themeFadeTimer = null;
    html.classList.remove('theme-fade');
  }, THEME_FADE_MS + 40);
}

export function setPalette(palette: import('../shared/types').PaletteName): void {
  if (db.prefs.palette === palette) return;
  db.prefs.palette = palette;
  void api.setPrefs({ palette });
  applyPaletteClass(palette);
  applyTerminalTheme();
  repaintContent();
}

export function setTerminalFont(font: string | null | undefined): void {
  db.prefs.font = font === null ? undefined : (font || undefined);
  void api.setPrefs({ font: font === null ? null : db.prefs.font });
  applyFontPrefs();
  applyTerminalFont();
}

export function setTerminalFontSize(size: number | undefined): void {
  db.prefs.fontSize = size;
  void api.setPrefs({ fontSize: db.prefs.fontSize });
  applyFontPrefs();
  applyTerminalFont();
}

function wireTheme(): void {
  $('#themeBtn').addEventListener('click', toggleTheme);
}

function wireWindowControls(): void {
  const setMaximizedClass = (max: boolean): void => {
    ui.maximized = max;
    document.body.classList.toggle('maximized', max);
  };
  api.onMaximized(setMaximizedClass);
  /* Reloads can land in a maximized window; sync the glyph and Linux corners. */
  void getCurrentWindow().isMaximized().then(setMaximizedClass);
  /* html.fullscreen drives the macOS side-tools reflow: fullscreen hides the
     traffic lights, so the sidebar header buttons stop hugging the right
     edge. Sync once on boot too — a reload can land mid-fullscreen. */
  const setFullscreenClass = (full: boolean): void => {
    document.documentElement.classList.toggle('fullscreen', full);
  };
  api.onFullscreen(setFullscreenClass);
  void getCurrentWindow().isFullscreen().then(setFullscreenClass);
  /* Windows and Linux share these window buttons; macOS keeps its native
     traffic lights. The elements and cross-platform handlers exist everywhere. */
  $('#winMinBtn').addEventListener('click', () => { api.minimize(); });
  $('#winMaxBtn').addEventListener('click', () => { api.toggleMaximize(); });
  /* X closes the window, but the backend turns that into a hide: the app
     keeps running in the background with its tray icon (see src-tauri/
     src/tray.rs), so agents, the approval bridge and the remote monitor stay
     alive. Left-click the tray icon to bring the window back; Quit for real
     is the tray menu's Quit item or Settings -> Quit. */
  $('#winCloseBtn').addEventListener('click', () => { api.close(); });
  wireWindowDrag();
}

/* Manual window drag, threshold-based: invoke startDragging() only after the
   pointer actually moves. Starting it on bare mousedown makes a click without
   movement open a drag session that never sees the mouseup — macOS then eats
   the next click and overrides the cursor. */
const DRAG_SKIP = 'button, a, input, select, textarea, .tab';

function wireWindowDrag(): void {
  const bar = $('#titlebar');
  /* the drag listeners live on the window for the life of the app; one
     signal keeps a re-wire from stacking a second set */
  windowDrag.abort();
  windowDrag = new AbortController();
  const opts = { signal: windowDrag.signal };
  let armed: { x: number; y: number } | null = null;
  bar.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    if ((e.target as Element).closest(DRAG_SKIP)) return;
    e.preventDefault();
    armed = { x: e.clientX, y: e.clientY };
  });
  window.addEventListener('mousemove', e => {
    if (!armed) return;
    if (e.buttons !== 1) { armed = null; return; }
    if (Math.hypot(e.clientX - armed.x, e.clientY - armed.y) < 4) return;
    armed = null;
    void getCurrentWindow().startDragging();
  }, opts);
  window.addEventListener('mouseup', () => { armed = null; }, opts);
  bar.addEventListener('dblclick', e => {
    if ((e.target as Element).closest(DRAG_SKIP)) return;
    api.toggleMaximize();
  });
}

function clampSidebarWidth(clientX: number): number {
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(window.innerWidth * MAX_SIDEBAR_RATIO, clientX));
}

function wireSidebarResize(): void {
  const resize = $('#sidebarResize');
  let resizing = false;
  resize.addEventListener('pointerdown', e => {
    if (window.matchMedia('(max-width:900px)').matches) return;
    resizing = true;
    resize.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing-sidebar');
  });
  resize.addEventListener('pointermove', e => {
    if (!resizing) return;
    db.prefs.sidebarWidth = clampSidebarWidth(e.clientX);
    document.documentElement.style.setProperty('--sidebar-width', db.prefs.sidebarWidth + 'px');
  });
  resize.addEventListener('pointerup', () => {
    if (!resizing) return;
    resizing = false;
    void api.setPrefs({ sidebarWidth: db.prefs.sidebarWidth });
    document.body.classList.remove('resizing-sidebar');
  });
}

function wireAppBar(): void {
  paintStaticIcons();
  wirePaneToggle();
  wireHistory();
  wireScrim();
  wireTheme();
  wireWindowControls();
  wireSidebarResize();
  wireGitPill();
  wirePluginTopbar();
}

/* ---------------- plugin host lifecycle events ----------------
   The three events a plugin may subscribe to. They are derived from state the
   app already tracks rather than from new backend emitters, so subscribing
   costs nothing when no plugin is listening. */

function subscribeHostEvent(event: string, cb: (payload: unknown) => void): () => void {
  switch (event) {
    case 'workspace:changed':
      return api.onBranch((wsId, branch) => cb({ workspaceId: wsId, branch }));
    case 'tab:activated':
      return onTabActivated(cb);
    case 'tab:closed':
      return onTabClosed(cb);
    default:
      console.warn(`[plugin-host] unknown host event \`${event}\``);
      return () => {};
  }
}

const tabActivatedSubs = new Set<(payload: unknown) => void>();
const tabClosedSubs = new Set<(payload: unknown) => void>();

/* the tab the host last reported as active, so a pane-focus change inside it
   can be reported against the same tab without the caller repeating it */
let lastActiveTab: string | null = null;
let lastActivePane: string | null = null;

function onTabActivated(cb: (payload: unknown) => void): () => void {
  tabActivatedSubs.add(cb);
  try {
    cb({ tabId: lastActiveTab, paneId: lastActivePane });
  } catch (e) {
    console.error('[plugin-host] tab:activated listener threw', e);
  }
  return () => { tabActivatedSubs.delete(cb); };
}

function onTabClosed(cb: (payload: unknown) => void): () => void {
  tabClosedSubs.add(cb);
  return () => { tabClosedSubs.delete(cb); };
}

/**
 * Called by the tab strip when the active tab changes.
 *
 * `paneId` is the focused pane inside it, or null when the shell does not know
 * yet — on a tab switch the pane only reports itself once xterm takes focus, so
 * `emitPaneFocused` follows a moment later. Pane focus otherwise lives only in
 * the DOM (`.pane.focused`), and this is the only signal a plugin gets about
 * what the user is actually looking at.
 */
export function emitTabActivated(tabId: string | null, paneId: string | null = null): void {
  lastActiveTab = tabId;
  lastActivePane = paneId;
  for (const cb of tabActivatedSubs) {
    try {
      cb({ tabId, paneId });
    } catch (e) {
      console.error('[plugin-host] tab:activated listener threw', e);
    }
  }
}

/**
 * Called when focus moves to another pane inside the already-active tab.
 *
 * A tab switch reports the new tab with a null pane, because the pane only
 * knows its own focus once xterm takes it. Rather than add a second event for
 * one field, the same event carries the pane.
 */
export function emitPaneFocused(paneId: string | null): void {
  emitTabActivated(lastActiveTab, paneId);
}

/** Called by the tab strip when a tab is removed. */
export function emitTabClosed(tabId: string): void {
  for (const cb of tabClosedSubs) {
    try {
      cb({ tabId });
    } catch (e) {
      console.error('[plugin-host] tab:closed listener threw', e);
    }
  }
}

/* ---------------- plugin-contributed topbar buttons ----------------
   Rendered from the manifest alone, so a button appears even though the
   plugin's code has not been imported. The click activates the plugin first
   (lazy activation) and then runs the command. */

function wirePluginTopbar(): void {
  const host = document.getElementById('pluginTopbar');
  if (!host) return;
  host.innerHTML = '';
  for (const entry of topbarEntries()) {
    const icon = contributionIcon(entry.pluginId, entry.contribution, pluginAssetUrl);
    const label = contributionLabel(entry.contribution);
    const btn = h('button', {
      class: 'tbtn plugin-topbar-btn',
      type: 'button',
      title: `${label} — ${entry.pluginName}`,
      'aria-label': label,
      dataset: { plugin: entry.pluginId, contribution: entry.contribution.id },
      onclick: () => {
        void ensureActive(entry.pluginId).then(ok => {
          if (ok) entry.run();
          else console.warn(`[plugin:${entry.pluginId}] could not activate to run \`${entry.contribution.id}\``);
        });
      },
    }, icon ?? h('span', { class: 'plugin-topbar-label' }, label));
    host.append(btn);
  }
}

function wireGitPill(): void {
  const pill = document.getElementById('gitChangesPill');
  if (!pill) return;
  pill.addEventListener('click', () => toggleGitPanel());
}

registerRenderers({ root: renderRoot, content: renderContentInner, sidebar: renderSidebar });

/* ---------------- clock: refresh relative times ---------------- */

/* The Changes-pill heartbeat lives in gitPanel.ts (startPillHeartbeat): 15 s,
   stood down while the panel's own 4 s poll covers the active workspace, and
   skipped while the tab is hidden. */
startPillHeartbeat();

setInterval(() => {
  $$('[data-ts]').forEach(el => {
    const ts = Number((el as HTMLElement).dataset.ts);
    el.textContent = String(ts).length > 6 ? rel(ts) : '';
    el.title = abs(ts);
  });
}, 30000);

/* ---------------- boot ---------------- */

async function loadInitialBranches(): Promise<void> {
  await Promise.all(db.workspaces.map(async w => {
    branches.set(w.id, await api.branchFor(w.path));
  }));
}

let statusAudio: AudioContext | null = null;
const lastAgentStates: Record<string, string | null | undefined> = {};

/* Global error handler: catch unhandled promise rejections so UI failures
   are visible instead of silently breaking plugin views. */
window.addEventListener('unhandledrejection', e => {
  console.error('[unhandled-rejection]', e.reason);
});
/* both handlers above are app-lifetime by design: one document, one window,
   and the app never re-initialises. Everything that is created and destroyed
   more than once (menus, flyouts, panels, panes, key capture) hangs off an
   AbortController instead. */

async function playAgentStatusSound(kind: 'finished' | 'blocked' | 'idle'): Promise<void> {
  if (db.prefs.notifEnabled === false || db.prefs.notifSound === false) return;
  const AudioCtor = window.AudioContext ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return;
  statusAudio ??= new AudioCtor();
  await statusAudio.resume();
  const now = statusAudio.currentTime;
  const notes = kind === 'blocked' ? [220, 165] : kind === 'finished' ? [660, 880] : [520, 660];
  for (const [index, frequency] of notes.entries()) {
    const oscillator = statusAudio.createOscillator();
    const gain = statusAudio.createGain();
    const at = now + index * 0.12;
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.22, at + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
    oscillator.connect(gain).connect(statusAudio.destination);
    oscillator.start(at);
    oscillator.stop(at + 0.24);
  }
}

function notifyAgentTransition(id: string, state: string | null | undefined): void {
  const previous = lastAgentStates[id];
  lastAgentStates[id] = state;
  if (previous === undefined || previous === state) return;
  if (state === 'blocked') void playAgentStatusSound('blocked');
  else if (previous === 'working' && state === 'idle') void playAgentStatusSound('finished');
  else if (previous === 'blocked' && state === 'idle') void playAgentStatusSound('idle');
}


function subscribeRuntime(): void {
  /* Runtime ticks arrive ~1 Hz per backend change. A full renderSidebar()
     rebuilds the whole nav each time; patch the status rows in place and
     only fall back to a full render when the pane set itself changed. */
  let pending: ReturnType<typeof setTimeout> | null = null;
  api.onRuntimeStatus(statuses => {
    let structureChanged = false;
    for (const [id, st] of Object.entries(statuses)) {
      notifyAgentTransition(id, st.state);
      if (!(id in runtime)) structureChanged = true;
      runtime[id] = st;
      if (st.running) activity[id] = Date.now();
    }
    for (const id of Object.keys(runtime)) {
      if (!(id in statuses)) { delete runtime[id]; structureChanged = true; }
    }
    if (structureChanged) { renderSidebar(); return; }
    if (pending !== null) return;
    pending = setTimeout(() => {
      pending = null;
      if (!patchPaneStatuses()) renderSidebar();
    }, 100);
  });
}

function restoreInitialView(restored: import('../shared/types').TabRec[]): void {
  if (restored.length) { activate('term:' + restored[0].id); return; }
  if (!db.workspaces.length) { ui.route = { view: 'welcome' }; }
  render();
}

function logSmokeIfRequested(): void {
  if ((window as unknown as { __BENTOMUX_SMOKE?: boolean }).__BENTOMUX_SMOKE) {
    console.log('[smoke-render] ok workspaces=' + db.workspaces.length + ' tabs=' + ui.tabs.length);
  }
}

/* The boot splash is static markup in index.html (see the inline style there),
   so it is on screen from the first frame. Fade it out once the initial route
   has rendered and remove it — idempotent because the boot error path may call
   it too. Double rAF: the first frame applies the route, the second confirms
   the browser actually painted it, so the fade never reveals a half-built
   shell. */
let bootSplashGone = false;
function hideBootSplash(): void {
  if (bootSplashGone) return;
  bootSplashGone = true;
  const splash = document.getElementById('bootSplash');
  if (!splash) return;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      splash.classList.add('boot-splash--done');
      /* remove after the fade; the timeout is the fallback for a splash that
         never fires transitionend (reduced-motion, hidden window) */
      splash.addEventListener('transitionend', () => splash.remove(), { once: true });
      window.setTimeout(() => splash.remove(), 400);
    });
  });
}

function wireUpdateBanner(): void {
  const banner = document.getElementById('updateBanner');
  if (!banner) return;
  const b = banner;
  let dismissed = false;

  /* the bar element is created once and reused across repaints so the fill can
     animate smoothly while chunks arrive instead of being rebuilt each frame */
  const barFill = h('div', { class: 'update-progress-fill' });
  const bar = h('div', { class: 'update-progress-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, barFill);
  const barPct = h('span', { class: 'update-progress-pct' }, '');
  const progressWrap = h('div', { class: 'update-progress' }, h('div', { class: 'update-progress-track' }, bar), barPct);

  function paint(): void {
    const s = updateStatus;
    if (dismissed || (s.phase !== 'available' && s.phase !== 'downloading' && s.phase !== 'ready')) {
      b.hidden = true;
      return;
    }
    b.hidden = false;
    b.innerHTML = '';
    b.classList.toggle('update-banner--progress', s.phase === 'downloading' || s.phase === 'ready');

    const msg = s.phase === 'downloading'
      ? 'Downloading v' + s.available + '…'
      : s.phase === 'ready'
        ? 'Bentomux v' + s.available + ' installed — restart to apply'
        : 'Bentomux v' + s.available + ' available';

    const body = h('div', { class: 'update-banner-body' }, h('span', { class: 'update-banner-msg' }, msg));

    if (s.phase === 'downloading' || s.phase === 'ready') {
      const pct = Math.max(0, Math.min(100, s.progress));
      barFill.style.width = pct + '%';
      bar.setAttribute('aria-valuenow', String(pct));
      barPct.textContent = pct + '%';
      progressWrap.style.display = '';
      body.append(progressWrap);
    }

    const kids: HTMLElement[] = [body];

    if (s.phase === 'available' || s.phase === 'ready') {
      kids.push(h('button', {
        class: 'btn primary',
        type: 'button',
        onclick: () => { void import('./views/settings').then(m => m.openSettingsModal()); },
      }, s.phase === 'ready' ? 'Restart' : 'Update'));
    }
    kids.push(h('button', {
      class: 'btn ghost',
      type: 'button',
      title: s.phase === 'downloading' ? 'Hide — download continues in the background' : 'Dismiss',
      onclick: () => { dismissed = true; b.hidden = true; },
    }, '×'));
    b.append(...kids);
  }

  onUpdateChange(paint);
  paint();
}

async function boot(): Promise<void> {
  const bootStart = performance.now();
  setDb(await api.getState());
  /* divider positions before the first terminal mounts: mountAxis reads them */
  seedPaneRatios(db.prefs.paneRatios);

  /* wire the plugin host before anything can activate a plugin: storage and
     events need modules that import this one, so they are handed over rather
     than imported from the loader */
  bindHost({
    storageGet: (id, key) => api.pluginDataGet(id, key),
    storageSet: (id, key, value) => api.pluginDataSet(id, key, value),
    storageDelete: (id, key) => api.pluginDataDelete(id, key),
    storageKeys: id => api.pluginDataKeys(id),
    hostEvent: (event, cb) => subscribeHostEvent(event, cb),
    openTab: (pluginId, tabId, title) => openPluginTab(pluginId, tabId, title),
    openModal: (pluginId, modalId, title) => openPluginModalInApp(pluginId, modalId, title),
  });
  /* a disabled or reloaded plugin must release the UI it mounted in the
     shell, not just its registry entries */
  onTeardown(pluginId => {
    disposePluginViews(pluginId);
    disposeWidgets();
  });

  /* Sync dark class when OS theme changes and user is on 'system' */
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (!db.prefs.theme || db.prefs.theme === 'system') applyTheme();
  });

  /* live subscriptions before anything renders */
  initTerminalEvents();
  api.onBranch((wsId, branch) => {
    branches.set(wsId, branch);
    renderSidebar();
    renderTabs();
    /* the pill is keyed on the active workspace; if the branch that just
       changed belongs to the active workspace, re-fetch the diff stat so
       the +N -N stays in sync without the user opening the panel. */
    if (wsId === db.activeWorkspaceId) void refreshChangesPill();
  });
  api.onRemoteWatching(setRemoteHeldPanes);
  subscribeRuntime();
  initAgentEvents();

  /* restore last session's tabs as fresh shells. Awaited: tab registration
     must land before the first paint or the initial route is empty. */
  const restored = await api.restoreTabs();
  for (const rec of restored) {
    registerRestoredTab(rec);
    activity[rec.id] = Date.now();
  }

  wireAppBar();
  initKeyboard();
  /* File > Close Pane (Cmd+W). Skipped while a modal owns the screen, same as
     the keyboard handler's guard. */
  api.onClosePane(() => {
    if (!currentModal) closeFocusedPaneOrTab();
  });

  restoreInitialView(restored);
  hideBootSplash();
  logSmokeIfRequested();
  console.info('[perf] renderer-boot-ms=' + Math.round(performance.now() - bootStart));

  /* everything below is deferred past first paint: branch names, the Changes
     pill, and plugin activation each cost IPC git spawns. They fill in
     within a beat without blocking the shell. */
  void loadInitialBranches().then(() => renderSidebar());
  void refreshChangesPill();
  /* Ask the OS once per launch while the feature is on: a fresh install has
     never authorized notifications, and macOS drops (silently) the first
     alerts otherwise. A "no" answer raises the settings dialog. */
  if (db.prefs.notifAgentState !== false && db.prefs.notifEnabled !== false) {
    void ensureNotifyPermission();
  }

  /* Plugins come last, and deliberately: their activation must not delay the
     shell's first paint. Services start here too, once the window is
     interactive (docs/PLUGIN_PLATFORM.md §2). A failure in this step is the
     plugin host's problem, never the app's — boot has already succeeded. */
  void initPlugins()
    .then(() => {
      /* a successful boot clears the safe-mode counter; if the app got this
         far, the previous failures were not this session's */
      return api.pluginReportReady();
    })
    .catch(e => console.error('[plugin-host] init failed', e));

  /* surfaces that render plugin entries re-render when the registry changes:
     activation is lazy, so a button's icon or a widget's body can appear
     after the first paint */
  onPluginsChanged(() => {
    wirePluginTopbar();
    renderSidebar();
    /* the strip carries plugin tabs, so a plugin that was uninstalled or
       disabled while its tab was open has to leave it too */
    renderTabs();
    /* the widget list is the welcome page, and an open plugin tab falls back
       to its "no longer active" notice once the registry drops its renderer */
    if (ui.route.view === 'welcome' || ui.route.view === 'plugin') {
      renderContentInner(ui.route);
    }
  });

  /* update check (after render so UI is not blocked) */
  wireUpdateBanner();
  initAutoUpdate(db.prefs.autoUpdate !== false);
}
boot().catch(e => {
  console.error(e);
  /* boot never reached first paint, so the splash is still up: take it down
     or it would hide the only explanation the user gets */
  hideBootSplash();
  document.body.innerText = 'Bentomux boot error: ' + (e instanceof Error ? e.message : String(e));
});
