/* ---------------- terminal view (xterm.js over node-pty) ----------------
   Each pane owns a persistent xterm instance living in a parking-lot div;
   switching tabs MOVES the DOM nodes, preserving scrollback and state.
   A tab may hold up to two panes side by side (split view). */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { openUrl } from '@tauri-apps/plugin-opener';
import '@xterm/xterm/css/xterm.css';
import { h, $ } from '../dom';
import { ic } from '../icons';
import { openContextMenu, type MenuEntry } from '../components/menu';
import { emitPaneFocused } from '../main';
import { renderSidebar, currentNewLeaves } from '../render';
import { leafIds, type PaneNode } from '../../shared/split-tree';
import { gridEchoAction, heldOffProposal } from '../../shared/remote-grid';
import type { FileDropEvent } from '../../shared/types';
import { db } from '../store';
import { terminalBackgroundIsTransparent, xtermTheme } from '../terminal-theme';
import { splitTerminalPane, closeTerminalPane, moveTerminalPane, setNodeDir, syncWorkspaceForPane } from './tabs';
import { wirePaneDrag, type PaneSide } from './pane-drag';
import { SCROLL_SENSITIVITY, WINDOWS_SCROLL_SENSITIVITY, wireWheelGuard } from './wheel';
import { wireClickFallback } from './click-fallback';
import { registerRemotePane, notePtyExit } from './remote-backlog';
import api from '../../preload/bentomux';

interface Live {
  id: string;
  term: Terminal;
  fit: FitAddon;
  host: HTMLElement;
  observer: ResizeObserver | null;
  lastCols: number;
  lastRows: number;
  /* true while a remote viewer holds this pane's grid: the daemon runs at
     the viewer's size, so refit keeps the display there instead of fighting
     (see remote-grid.ts and reconcileGrid). */
  foreignGrid: boolean;
  daemonRows: number;
  daemonCols: number;
  /* the daemon does not own this pane (a stale tab after a restart): it can
     never be resized or replayed, so stop asking */
  gone: boolean;
  /* every listener this pane owns hangs off one signal, so dispose() is a
     single abort() instead of a list of removeEventListener calls that a new
     listener can silently fall off */
  events: AbortController;
}

const lives = new Map<string, Live>();
const pending = new Map<string, string>();
const lastFocus = new Map<string, number>();
const outputQueue = new Map<Live, string>();
let outputFrame: number | null = null;
let outputTimer: number | null = null;

/* xterm parses asynchronously and only calls a write's callback once the chunk
   is through the parser. A pane whose oldest chunk has been outstanding this
   long has a parser that stopped: its screen and its byte stream no longer
   agree, so it gets replayed from the daemon instead of rendering over a hole. */
const WRITE_STALL_MS = 8000;
/* how often the stall watchdog looks at the panes it is watching */
const WRITE_WATCHDOG_MS = 1000;
let writeWatchdog: number | null = null;
const stalledSince = new Map<string, number>();

/* Output for a pane that is not mounted yet (its workspace is not the active
   one) is buffered until it mounts. Without a cap a busy agent in a
   background workspace grows that string forever; keep the tail, which is
   what the screen shows. */
const PENDING_MAX = 256 * 1024;
/* A frame for a visible pane past this size is written immediately instead of
   waiting for the next rAF. The queue holds that pane's bytes in order and
   nothing moved on without them, so a big frame costs latency and never
   correctness — replaying the daemon's screen over it would trade a slow frame
   for a full-screen repaint, and every repaint is another chance for the pane
   and the daemon to disagree. */
const PTY_FRAME_MAX = 512 * 1024;
/* how long a queued frame may wait for rAF before a timer drains it */
const PTY_FLUSH_FALLBACK_MS = 32;

/* Panes whose buffered output was dropped for size. The daemon owns the
   authoritative vt100 screen for every pane, so a pane in this set asks for a
   formatted replay when it mounts instead of guessing from a truncated tail. */
const resyncNeeded = new Set<string>();

function bufferPending(id: string, chunk: string): void {
  const buf = (pending.get(id) || '') + chunk;
  if (buf.length > PENDING_MAX) {
    /* A truncated tail cannot be replayed safely. It starts mid-escape and
       lands on top of a screen that has scrolled on without it, so the pane
       rendered whatever half-sequence happened to survive — the garbled text
       users see after leaving an agent running in a background tab. Drop the
       bytes and let the daemon replay the real screen on mount. */
    pending.delete(id);
    resyncNeeded.add(id);
    return;
  }
  pending.set(id, buf);
}
/* per-axis divider position within a session ('%' of the axis) */
const ratioByNode = new Map<string, number>();
let parking: HTMLElement;
/* the two window-level listeners, kept in one place so init is idempotent */
let appEvents = new AbortController();

const MIN_RATIO_PCT = 15;
const MAX_RATIO_PCT = 85;
const FOCUS_TOGGLE_SELECTOR = '.workspace-child[data-pane]';
/* the panes that appeared in the current repaint (a split). Set by
   terminalPage() from the render registry before the tree is mounted. */
let newPanes = new Set<string>();

/* POSIX single-quote escaping (same rules as Python's shlex.quote): keeps
   spaces, quotes, `$`, backticks and globs in a path from being re-read by
   the shell once we type the path into the PTY. */
function quotePath(path: string): string {
  return /[^\w@%+=:,./-]/.test(path) ? "'" + path.replace(/'/g, "'\\''") + "'" : path;
}

function writePaths(tabId: string, paths: string[]): void {
  api.writeTab(tabId, paths.map(quotePath).join(' '));
}

/* re-theme every live terminal in place — palette and custom-color changes
   repaint the stylesheet without a full render() */
export function applyTerminalTheme(): void {
  if (!lives.size) return;
  for (const live of lives.values()) updateTerminalTheme(live.term);
}

export function updateTerminalTheme(term: Terminal): void {
  const transparent = terminalBackgroundIsTransparent();
  /* Enable transparency before applying a transparent theme; disable it only
     after replacing that theme with an opaque background. */
  if (transparent) term.options.allowTransparency = true;
  term.options.theme = xtermTheme() as never;
  if (!transparent) term.options.allowTransparency = false;
}

function monoFont(): string {
  const pref = db.prefs.font;
  if (pref) return pref;
  /* SF Mono/Menlo guaranteed on macOS with box-drawing support.
     ui-monospace can resolve to proportional fonts (Verdana) → skip it */
  const fallback = '"SF Mono", Menlo, Monaco, Consolas, "Courier New", monospace';
  return fallback;
}

/* One place decides whether the PTY hears about a grid size. Both the refit
   path and xterm's own onResize land here, and the last-sent grid is the gate:
   notifying twice resizes the pty twice, and a TUI answers every resize with a
   full redraw — which is what flickers while an agent streams. */
function notifyResize(live: Live): void {
  if (live.term.cols === live.lastCols && live.term.rows === live.lastRows) return;
  live.lastCols = live.term.cols;
  live.lastRows = live.term.rows;
  api.resizeTab(live.id, live.lastCols, live.lastRows);
}

function refitTerminal(live: Live, notifyPty = false): void {
  if (!live.host.isConnected || parking.contains(live.host)) return;
  try {
    /* FitAddon floors its proposal at one row and two columns. A pane that
       is momentarily shorter than a single cell (first mount, a split being
       dragged, a window restore) would otherwise resize the grid to one row:
       the app reflows its entire screen into that row and the backend parser
       drops below the smallest grid vt100 survives. Keep the last good grid
       and wait for a real one. */
    const proposal = live.fit.proposeDimensions();
    if (!proposal || proposal.rows < 2) return;
    /* a remote viewer holds this pane's grid: the pty is at the viewer's
       size, so refitting the display to the desktop's box would draw the
       pane on a grid the shell is not writing for. Hold the display at the
       daemon's grid until the viewer leaves. */
    if (live.foreignGrid) {
      const daemon = { rows: live.daemonRows, cols: live.daemonCols };
      if (heldOffProposal(proposal, daemon)) {
        if (proposal.cols !== daemon.cols || proposal.rows !== daemon.rows) {
          try { live.term.resize(daemon.cols, daemon.rows); } catch { /* parked */ }
          /* the sent-grid gate: the resize below must not reach the pty */
          live.lastCols = daemon.cols;
          live.lastRows = daemon.rows;
        }
        return;
      }
      /* the daemon no longer reports the held grid: the viewer left and
         release_watch restored the desktop's size — refit freely again */
      live.foreignGrid = false;
    }
    /* fit() clears the renderer before it compares sizes, so calling it on a
       grid that already matches still repaints every cell. ResizeObserver
       fires on every layout pass — and a sidebar status tick is a layout
       pass — so an unconditional fit() flickers the pane once a second while
       an agent works. Only resize when the proposal really differs. */
    if (proposal.cols !== live.term.cols || proposal.rows !== live.term.rows) {
      live.fit.fit();
    }
    if (notifyPty) notifyResize(live);
  } catch {
    /* terminal may be between tab mounts */
  }
}

/* both flush triggers are armed together and disarmed together, so one frame
   is never written twice */
function disarmFlush(): void {
  if (outputFrame !== null) {
    cancelAnimationFrame(outputFrame);
    outputFrame = null;
  }
  if (outputTimer !== null) {
    clearTimeout(outputTimer);
    outputTimer = null;
  }
}

function armFlush(): void {
  if (outputFrame !== null || outputTimer !== null) return;
  outputFrame = requestAnimationFrame(flushTerminalOutput);
  /* rAF is throttled to nothing in an occluded or minimized window even
     though visibilityState still reads 'visible'. Without this the queue
     only drains when the window comes back, which is the freeze-then-dump
     the user sees. */
  outputTimer = window.setTimeout(flushTerminalOutput, PTY_FLUSH_FALLBACK_MS);
}

function flushTerminalOutput(): void {
  disarmFlush();
  for (const [live, output] of outputQueue) {
    /* host detached between enqueue and frame: keep the bytes for the next
       mount instead of dropping them (dropped escape state can leave the
       pane blank while the shell is still running) */
    if (!live.host.isConnected || parking.contains(live.host)) {
      bufferPending(live.id, output);
      continue;
    }
    writeToTerminal(live, output);
  }
  outputQueue.clear();
}

/* Hand one chunk to xterm and put the pane on the stall watch.

   Two failures live here and only one of them can be caught. When xterm's own
   write buffer is past its flow-control ceiling, `write()` throws outright and
   the bytes are discarded — that is the catch below. When the *parser* throws,
   xterm rethrows it on a microtask far from this stack, skips the chunk's
   callback, and carries on writing every later byte into a screen that is one
   frame of escape state short. The callback is the only receipt we get, so a
   receipt that never arrives is what the watchdog looks for. */
function writeToTerminal(live: Live, output: string): void {
  if (!stalledSince.has(live.id)) stalledSince.set(live.id, Date.now());
  armWriteWatchdog();
  try {
    live.term.write(output, () => {
      /* any receipt proves the parser is still moving through this pane's
         stream, which is all the watchdog needs to know */
      stalledSince.delete(live.id);
    });
  } catch {
    stalledSince.delete(live.id);
    dropAndResync(live);
  }
}

function armWriteWatchdog(): void {
  if (writeWatchdog !== null) return;
  writeWatchdog = window.setInterval(() => {
    if (!stalledSince.size) {
      if (writeWatchdog !== null) window.clearInterval(writeWatchdog);
      writeWatchdog = null;
      return;
    }
    const now = Date.now();
    for (const [id, since] of stalledSince) {
      if (now - since < WRITE_STALL_MS) continue;
      stalledSince.delete(id);
      const live = lives.get(id);
      if (!live) continue;
      console.error('[terminal] pane stopped parsing its output, replaying screen:', id);
      dropAndResync(live);
    }
  }, WRITE_WATCHDOG_MS);
}

/* this pane's local bytes can no longer be trusted: throw them away and let
   the daemon replay its authoritative screen */
function dropAndResync(live: Live): void {
  pending.delete(live.id);
  /* a pane on screen has no mount coming, so ask for the replay now. The
     replay opens with a screen clear and a DEC-state reset (terminal.rs
     state_formatted), so it repaints over whatever partial frame is showing
     and takes the pane's leftover charsets and scroll region with it — and
     unlike term.reset() it leaves the pane's input and resize handlers intact. */
  if (live.host.isConnected && !parking.contains(live.host)) {
    api.attachTab(live.id);
  } else {
    resyncNeeded.add(live.id);
  }
}

function writeTerminalOutput(live: Live, chunk: string): void {
  /* requestAnimationFrame does not run while the window is hidden or
     minimized, so queueing behind it during a background run grows the string
     until the window comes back — and then one enormous write blocks the
     parser: the pane sits frozen and then dumps everything at once. Buffer
     through the capped path instead, which is exactly what it exists for. */
  if (document.visibilityState === 'hidden') {
    bufferPending(live.id, chunk);
    return;
  }
  const queued = (outputQueue.get(live) || '') + chunk;
  outputQueue.set(live, queued);
  if (queued.length > PTY_FRAME_MAX) {
    flushTerminalOutput();
    return;
  }
  armFlush();
}

function repaintTerminals(): void {
  if (document.visibilityState !== 'visible') return;
  requestAnimationFrame(() => {
    for (const live of lives.values()) {
      /* output that arrived while the window was hidden went to the capped
         buffer (rAF does not run there); mount it now or the pane shows a
         screen that stopped updating the moment the user looked away */
      if (live.host.isConnected && !parking.contains(live.host)) {
        /* this pane overflowed its buffer while hidden: the daemon's replay is
           the only truthful screen left, and the pane is on screen to take it */
        if (resyncNeeded.delete(live.id)) {
          pending.delete(live.id);
          api.attachTab(live.id);
        } else {
          const buffered = pending.get(live.id);
          if (buffered) {
            pending.delete(live.id);
            writeTerminalOutput(live, buffered);
          }
        }
      }
      refitTerminal(live);
    }
  });
}

const DEFAULT_TERM_FONT_SIZE = 12.5;

function termFontSize(): number {
  return db.prefs.fontSize || DEFAULT_TERM_FONT_SIZE;
}

/* push prefs font onto every live terminal, including parked panes */
export function applyTerminalFont(): void {
  for (const live of lives.values()) {
    live.term.options.fontFamily = monoFont();
    live.term.options.fontSize = termFontSize();
    /* cell metrics changed; refit so lines fill the pane again.
       Parked hosts have no layout, so fit() would throw. */
    refitTerminal(live, true);
  }
}

/* ---------------- grid reconciliation ----------------

   A resize is a request, not a command: the daemon clamps it to 2x2 and drops
   it silently for an id it does not have. Until it answers with the grid it
   actually applied, the renderer cannot tell "landed" from "ignored", and a
   pane drawing at 100 cols into a pty reflowing at 80 renders every line of a
   TUI in the wrong place. The daemon echoes the applied grid together with
   whether a remote viewer holds it; this is the other half — a mismatch from
   a held grid is adopted (commands.rs suppresses the desktop's resize while
   it does), a mismatch with no holder is an orphaned hold (stop_remote's
   restore never ran, e.g. a hard kill) and the desktop re-asserts its own
   size on the next refit. */
function reconcileGrid(live: Live, rows: number, cols: number, held: boolean): void {
  if (rows < 2 || cols < 2) return;
  live.daemonRows = rows;
  live.daemonCols = cols;
  const action = gridEchoAction(
    { rows: live.term.rows, cols: live.term.cols },
    { rows, cols },
    held,
  );
  if (action === 'match') {
    /* the daemon runs the grid the pane already draws at */
    live.foreignGrid = false;
    return;
  }
  if (action === 'reassert') {
    /* nobody owns the daemon's grid: take the desktop's size back NOW.
       Waiting for the next refit parks the pane at the orphaned grid until
       a layout change happens to fire one — a Settings toggle never does. */
    live.foreignGrid = false;
    refitTerminal(live, true);
    return;
  }
  live.foreignGrid = true;
  /* set the sent grid first so the onResize this triggers does not bounce a
     request back at the daemon */
  live.lastCols = cols;
  live.lastRows = rows;
  try { live.term.resize(cols, rows); } catch { /* pane between mounts */ }
}

export function initTerminalEvents(): void {
  parking = $('#termParking');
  /* app-level, not per-pane: these two live as long as the window, but they
     still hang off one signal so a second init cannot stack a second pair */
  appEvents.abort();
  appEvents = new AbortController();
  const appOpts = { signal: appEvents.signal };
  window.addEventListener('focus', repaintTerminals, appOpts);
  document.addEventListener('visibilitychange', repaintTerminals, appOpts);
  api.onPtyData((id, chunk) => {
    const live = lives.get(id);

    if (
      live &&
      live.host.isConnected &&
      live.host.parentElement &&
      !parking.contains(live.host)
    ) {
      /* Batch PTY chunks before xterm parses them. Busy agents often emit many
         small chunks; one write per frame avoids repeated parser overhead. */
      writeTerminalOutput(live, chunk);
    } else {
      bufferPending(id, chunk);
    }
  });
  api.onPtyExit((id, _code) => {
    /* keep the dead shell visible until the user closes the pane/tab */
    const live = lives.get(id);
    if (live) live.term.write('\r\n\x1b[2m[process exited]\x1b[0m\r\n');
  });
  /* the grid the daemon actually applied — see reconcileGrid */
  api.onPtyGrid((id, rows, cols, held) => {
    const live = lives.get(id);
    if (live) reconcileGrid(live, rows, cols, held);
  });
  api.onPtyGridGone(id => {
    const live = lives.get(id);
    if (!live || live.gone) return;
    /* the daemon has no such pane: resize and replay are both no-ops there, so
       stop asking and keep whatever the pane already shows */
    live.gone = true;
    console.warn('[terminal] pane is not running in the pty daemon:', id);
  });
  api.onFileDrop(handleFileDrop);
}
/* xterm's default renderer is the DOM renderer: every frame it rebuilds the
   affected rows as real DOM nodes, and the WebView then re-lays-out and
   re-paints that text through WebCore. On a busy pane that dominates the
   renderer's CPU (the hot path is RenderBlock::layout / paint and the glyph
   width pass, not JavaScript). The WebGL addon draws the same cells into a
   canvas and hands the glyph work to the GPU, which is what the renderer is
   for.

   The addon is optional: a machine without WebGL2, or a driver that refuses
   the context, must still get a working terminal. So a failure is not
   fatal — xterm keeps the DOM renderer it already installed and the pane
   behaves exactly as before. */
export function loadGpuRenderer(term: Terminal): void {
  try {
    const addon = new WebglAddon();
    /* Upstream xtermjs/xterm.js#6068: dispose() does not release the WebGL2
       context, so every terminal that is opened and then closed leaves a
       zombie context behind. The browser caps the number of live contexts per
       document (around 16, driver dependent) and evicts the OLDEST one when
       the cap is crossed — which belongs to a pane that is still on screen,
       so that pane renders garbled. The count that matters is the cumulative
       number of created-and-disposed contexts, not the number of open panes,
       so the churn of opening and closing tabs is enough to get there.

       Releasing the context is what upstream does in 7.0.0; until then it is
       done here, the same way the issue's own workaround does it. The wrapper
       goes onto the addon before loadAddon(), because the addon manager
       snapshots dispose() at load time and calls that snapshot later. The
       context itself only exists once activate() has run, so it is looked
       up when dispose runs rather than now. */
    const releaseContext = (): void => {
      const gl = (addon as unknown as { _renderer?: { _gl?: WebGL2RenderingContext } })._renderer?._gl;
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    };
    const disposeAddon = addon.dispose.bind(addon);
    addon.dispose = () => {
      try {
        disposeAddon();
      } finally {
        /* even when the addon's own teardown throws, the context still has to
           go: that is the whole point of the wrapper */
        try {
          releaseContext();
        } catch {
          /* nothing to release, or the context was already gone */
        }
      }
    };
    term.loadAddon(addon);
    /* The GPU process can drop the context (a driver reset, the machine
       sleeping). xterm's DOM renderer is still there, so fall back to it
       instead of leaving a blank pane. */
    addon.onContextLoss(() => {
      console.warn('[terminal] WebGL context lost, falling back to the DOM renderer');
      try {
        addon.dispose();
      } catch {
        /* the addon is already gone; nothing to clean up */
      }
    });
  } catch (error) {
    console.warn('[terminal] WebGL renderer unavailable, using the DOM renderer:', error);
  }
}

/* Two link providers watch the same text: the OSC 8 handler and the
   WebLinksAddon regex. A raw URL printed by an agent matches both, and a
   late provider reply can drive a second activate for one click — the
   browser then shows the same page twice. Ignore a repeat of the same href
   within this window; a deliberate second click lands later. */
const LINK_REPEAT_MS = 400;
let lastOpenedLink: { href: string; at: number } | undefined;

export function openTerminalLink(_event: MouseEvent, uri: string): void {
  try {
    const url = new URL(uri);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    const now = Date.now();
    if (lastOpenedLink && lastOpenedLink.href === url.href && now - lastOpenedLink.at < LINK_REPEAT_MS) {
      return;
    }
    lastOpenedLink = { href: url.href, at: now };
    void openUrl(url.href).catch(error => {
      console.error('[terminal] failed to open link:', error);
    });
  } catch (error) {
    console.error('[terminal] invalid link:', error);
  }
}

function createXterm(tabId: string): {
  term: Terminal;
  fit: FitAddon;
  host: HTMLElement;
  events: AbortController;
} {
  const fontFamily = monoFont();
  const fontSize = termFontSize();
  /* Windows hands one event per notch (deltaY 100), so the trackpad multiplier
     that fixes macOS would move half a pane per notch here. */
  const isWindows = /Win/i.test(navigator.platform);
  const scrollSensitivity = isWindows ? WINDOWS_SCROLL_SENSITIVITY : SCROLL_SENSITIVITY;
  const term = new Terminal({
    theme: xtermTheme(),
    fontFamily,
    fontSize,
    fontWeight: 'normal',
    fontWeightBold: 'bold',
    letterSpacing: 0,
    cursorBlink: false,
    allowProposedApi: true,
    /* Transparent WebGL glyphs render noticeably thinner. Only enable this
       when a wallpaper needs to show through the terminal background. */
    allowTransparency: terminalBackgroundIsTransparent(),
    scrollback: 1000,
    scrollSensitivity,
    fastScrollSensitivity: 10,
    /* apps emit truecolor that assumes a dark canvas; on light backgrounds
       plain white must darken rather than vanish into the page */
    minimumContrastRatio: 3,
    /* xterm's built-in OSC 8 link provider takes priority over WebLinksAddon
       and defaults to window.confirm() + window.open(), which does nothing in
       the Tauri WebView; route OSC 8 clicks through the opener plugin too */
    linkHandler: { activate: openTerminalLink },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  /* xterm's built-in table is Unicode 6, and it measures every emoji as one
     cell. Every TUI measures them as two (string-width on the JS side, the
     Unicode width tables in the daemon's vt100 parser, and every native
     terminal), so each cursor move the app issues after an emoji lands one
     column off. The app paints against its own model of the screen: the cell
     it shifted over keeps whatever used to be there — the stray character
     users see after a long session, which scrolling moves around but never
     repairs. Unicode 11 is the table VS Code loads for the same reason. */
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = '11';
  term.loadAddon(new WebLinksAddon(openTerminalLink));
  const host = h('div', { class: 'terminal-host', 'data-tab-id': tabId });

  // MUST call term.open() before term.element is available
  term.open(host);

  loadGpuRenderer(term);

  const events = new AbortController();
  wireXtermEvents(term, tabId, events.signal);
  wireFocusIn(host, tabId, events.signal);
  wireWheelGuard(term, host, events.signal, {
    /* ConPTY drops mouse reports, so on Windows a wheel gesture is turned
       into the page keys a fullscreen program scrolls with */
    pageScroll: () => (isWindows ? data => api.writeTab(tabId, data) : undefined),
    mouseReportsWork: !isWindows,
  });
  wireClickFallback(term, host, events.signal, {
    /* ConPTY drops mouse reports, so on Windows a click on a program's
       clickable hint becomes the key the program binds for it */
    clickReportsWork: !isWindows,
    sendKey: () => (isWindows ? data => api.writeTab(tabId, data) : undefined),
  });
  const result = { term, fit, host, events };
  return result;
}

function wireXtermEvents(term: Terminal, tabId: string, signal: AbortSignal): void {
  term.attachCustomKeyEventHandler(e => {
    /* Ctrl+C / Cmd+C dengan selection aktif → copy; tanpa selection → biarkan SIGINT lewat */
    const isCopy = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && term.hasSelection();
    if (isCopy) {
      const sel = term.getSelection();
      if (sel) {
        e.preventDefault();
        void navigator.clipboard.writeText(sel);
        term.clearSelection();
      }
      return false;
    }
    /* Ctrl+V / Cmd+V / Ctrl+Shift+V → let the native paste event trigger wireClipboardPaste */
    const isPaste = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v';
    if (isPaste) {
      return true;
    }
    /* Cmd/Ctrl+Home → scroll to top instantly */
    if ((e.metaKey || e.ctrlKey) && e.key === 'Home' && e.type === 'keydown') {
      e.preventDefault();
      term.scrollToTop();
      return false;
    }
    /* Cmd/Ctrl+End → scroll to bottom instantly.
       A fullscreen program owns the viewport, and binds this key itself
       (Pi scrolls its transcript back to the newest message with it), so
       the key has to reach the program rather than xterm's history. */
    if ((e.metaKey || e.ctrlKey) && e.key === 'End' && e.type === 'keydown') {
      if (term.modes.sendFocusMode) return true;
      e.preventDefault();
      term.scrollToBottom();
      return false;
    }
    /* Shift+Enter → send a literal newline (\n) instead of the carriage
       return Enter sends, so AI CLIs insert a new line instead of submitting.
       xterm calls this handler for keydown *and* keypress, and its keypress
       path derives '\r' from the Enter charCode: block both, but write once. */
    if (e.shiftKey && e.key === 'Enter') {
      e.preventDefault();
      if (e.type === 'keydown') api.writeTab(tabId, '\n');
      return false;
    }
    return true;
  });
  term.onData(d => api.writeTab(tabId, d));
  term.onResize(() => {
    const live = lives.get(tabId);
    if (live) notifyResize(live);
  });
  wireClipboardPaste(term, tabId, signal);
}

/**
 * Normalise pasted text so newlines do not execute commands prematurely.
 * In AI CLIs (agy, Claude Code), '\r' acts as Enter (submit), while '\n' acts as a multiline newline.
 * xterm.js defaults to replacing '\n' with '\r', which causes premature command execution.
 * We replace CRLF and CR with LF (\n) and trim trailing newlines so pasted text does not auto-submit.
 */
export function cleanPastedText(text: string): string {
  let clean = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  clean = clean.replace(/\n+$/, '');
  return clean;
}

export function formatPastedText(text: string, isBracketed: boolean): string {
  const clean = cleanPastedText(text);
  if (!clean) return '';
  if (isBracketed) {
    return `\x1b[200~${clean}\x1b[201~`;
  }
  return clean;
}

let lastPasteTime = 0;
let lastPasteText = '';

export function resetPasteGuard(): void {
  lastPasteTime = 0;
  lastPasteText = '';
}

export function sendPastedText(term: Terminal, tabId: string, text: string): void {
  const now = Date.now();
  if (now - lastPasteTime < 250 && text === lastPasteText) {
    return;
  }
  lastPasteTime = now;
  lastPasteText = text;

  const isBracketed = Boolean((term as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes?.bracketedPasteMode);
  const formatted = formatPastedText(text, isBracketed);
  if (formatted) {
    api.writeTab(tabId, formatted);
  }
}

async function handleClipboardPaste(term: Terminal, tabId: string): Promise<void> {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      sendPastedText(term, tabId, text);
    }
  } catch (err) {
    console.error('[terminal] clipboard read error:', err);
  }
}

function handlePasteEvent(e: ClipboardEvent, term: Terminal, tabId: string): void {
  const cd = e.clipboardData;
  if (!cd) return;
  const files = Array.from(cd.files);
  if (!files.length) {
    for (const item of Array.from(cd.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length) {
    void Promise.all(files.map(stageClipboardFile)).then(paths => writePaths(tabId, paths));
    return;
  }
  const text = cd.getData('text/plain');
  if (text) {
    sendPastedText(term, tabId, text);
  }
}

/* Intercept paste events in capture phase so xterm's built-in handler never runs.
   xterm's internal paste replaces \n with \r, triggering premature Enter in CLIs.
   Image/file drops stage files in temp dir and type absolute paths. */
function wireClipboardPaste(term: Terminal, tabId: string, signal: AbortSignal): void {
  const onPaste = (e: ClipboardEvent) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    handlePasteEvent(e, term, tabId);
  };
  term.textarea?.addEventListener('paste', onPaste, { capture: true, signal });
}

/* resolves with the temp path, or with the clipboard's own file name when the
   blob cannot be read — a bare name beats writing nothing at all */
function stageClipboardFile(file: File): Promise<string> {
  const name = file.name || 'paste.png';
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onerror = () => resolve(name);
    reader.onload = () => {
      const dataUrl = String(reader.result);
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      resolve(api.saveTempFile(name, b64).catch(() => name));
    };
    reader.readAsDataURL(file);
  });
}

function markFocusedPane(host: HTMLElement, tabId: string): void {
  const pane = host.closest('.pane');
  if (pane) {
    for (const el of document.querySelectorAll('.pane.focused')) el.classList.remove('focused');
    pane.classList.add('focused');
    /* the class above is the only record of pane focus, and a plugin watching
       `tab:activated` needs to know which pane is on screen */
    emitPaneFocused(tabId);
  }
  /* keep the sidebar's per-pane item in step without a re-render */
  for (const el of document.querySelectorAll(FOCUS_TOGGLE_SELECTOR)) {
    el.classList.toggle('active', el.getAttribute('data-pane') === tabId);
  }
  /* focusing a pane makes its workspace the active one, so the Changes pill,
     the rail, and an open Git panel follow the shell the user is looking at
     even when the marker went stale through a path that skipped activate() */
  if (syncWorkspaceForPane(tabId)) renderSidebar();
}

/* xterm has no public focus event; its hidden textarea bubbles focusin */
function wireFocusIn(host: HTMLElement, tabId: string, signal: AbortSignal): void {
  host.addEventListener('focusin', () => {
    lastFocus.set(tabId, Date.now());
    markFocusedPane(host, tabId);
  }, { signal });
}

/* Tauri hands the whole window's OS drops to one webview event, so pick the
   pane under the cursor ourselves. `x`/`y` arrive as CSS pixels. A drop aimed
   at a divider, a gutter, or a point a few pixels off (the position mapping
   is not testable here) still targets the pane the pointer last resolved to. */
let lastDropHost: HTMLElement | null = null;

function clearDropHighlight(): void {
  for (const el of document.querySelectorAll('.terminal-host.drop-active')) el.classList.remove('drop-active');
}

function handleFileDrop(e: FileDropEvent): void {
  clearDropHighlight();
  if (e.type === 'leave') {
    lastDropHost = null;
    return;
  }
  const hit = document.elementFromPoint(e.x, e.y)?.closest('.terminal-host') as HTMLElement | null;
  if (hit) lastDropHost = hit;
  const host = hit ?? lastDropHost;
  if (e.type !== 'drop') {
    host?.classList.add('drop-active');
    return;
  }
  const tabId = host?.dataset.tabId;
  if (tabId && e.paths.length) writePaths(tabId, e.paths);
}

function ensureLive(tabId: string): Live {
  let live = lives.get(tabId);
  if (!live) {
    const { term, fit, host, events } = createXterm(tabId);
    live = {
      id: tabId,
      term,
      fit,
      host,
      observer: null,
      lastCols: 0,
      lastRows: 0,
      foreignGrid: false,
      daemonRows: 0,
      daemonCols: 0,
      gone: false,
      events,
    };
    lives.set(tabId, live);
    /* the phone's scrollback rides on this renderer's xterm buffer */
    registerRemotePane(tabId, live.term);
  }
  return live;
}

export function clearTerminalSelections(): void {
  for (const live of lives.values()) live.term.clearSelection();
  document.getSelection()?.removeAllRanges();
}

/** The DOM element of a mounted pane, or null when the pane is not on screen. */
export function paneElement(paneId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>('.pane[data-pane="' + CSS.escape(paneId) + '"]');
}

export function disposeTerminal(tabId: string): void {
  const live = lives.get(tabId);
  if (!live) return;
  /* the pane is gone: the phone must stop seeing its scrollback */
  notePtyExit(tabId);
  if (live.observer) live.observer.disconnect();
  /* the host element outlives the pane: it is parked, not destroyed, so its
     listeners would keep firing against a disposed xterm without this */
  live.events.abort();
  try { live.term.dispose(); } catch { /* already gone */ }
  pending.delete(tabId);
  resyncNeeded.delete(tabId);
  outputQueue.delete(live);
  stalledSince.delete(tabId);
  lastFocus.delete(tabId);
  lives.delete(tabId);
}

function observe(container: HTMLElement, live: Live): void {
  requestAnimationFrame(() => {
    if (live.observer) live.observer.disconnect();
    live.observer = new ResizeObserver(() => {
      requestAnimationFrame(() => refitTerminal(live, true));
    });
    live.observer.observe(container);
    try {
      /* xterm does not emit resize when restored dimensions already match;
         still notify the persistent PTY so TUI apps redraw after reconnect. */
      refitTerminal(live, true);
    } catch {
      /* tiny container on first paint */
    }
  });
}

/* the pane the user worked in most recently (default: the first) */
export function mostRecentPane(ids: string[]): string {
  return [...ids].sort((x, y) => (lastFocus.get(y) || 0) - (lastFocus.get(x) || 0))[0] || ids[0];
}

/* A sidebar row, a palette hit or an approval jump picked this pane: make it
   the focus target for the next mount, and take the caret now when the pane is
   already on screen — a page whose route did not move is never rebuilt, so
   priming alone left the caret in the pane the user was leaving. The
   mounted-and-visible test is the one the live data path uses. */
export function primePaneFocus(paneId: string): void {
  lastFocus.set(paneId, Date.now());
  const live = lives.get(paneId);
  if (live && live.host.isConnected && !parking.contains(live.host)) {
    try { live.term.focus(); } catch { /* pane gone */ }
  }
}

/* move focus to a specific pane of the active tab (keyboard focus actions) */
export function focusPane(paneId: string): void {
  lastFocus.set(paneId, Date.now());
  const live = lives.get(paneId);
  if (live) { try { live.term.focus(); } catch { /* pane gone */ } }
}

/* cycle focus through the tab's panes in creation order (Ghostty's
   goto_split:previous / :next) */
export function focusRelativePane(ids: string[], dir: -1 | 1): void {
  if (ids.length < 2) return;
  const current = mostRecentPane(ids);
  const idx = ids.indexOf(current);
  const next = ids[(idx + dir + ids.length) % ids.length];
  if (next) focusPane(next);
}

/* move focus to the nearest pane in a screen direction (Ghostty/iTerm2's
   directional split navigation). Panes are laid out by flexbox, so the
   geometry is read from the DOM: pick the pane whose centre lies in the
   requested direction and is closest, penalising off-axis drift so a pane
   straight ahead beats one that is only diagonally over. */
export function focusPaneInDirection(ids: string[], dir: 'left' | 'right' | 'up' | 'down'): void {
  if (ids.length < 2) return;
  const current = mostRecentPane(ids);
  const curEl = document.querySelector(`.pane[data-pane="${CSS.escape(current)}"]`);
  if (!curEl) return;
  const cur = curEl.getBoundingClientRect();
  const cx = cur.left + cur.width / 2;
  const cy = cur.top + cur.height / 2;
  const horizontal = dir === 'left' || dir === 'right';
  const sign = dir === 'left' || dir === 'up' ? -1 : 1;
  let best: string | null = null;
  let bestScore = Infinity;
  for (const id of ids) {
    if (id === current) continue;
    const el = document.querySelector(`.pane[data-pane="${CSS.escape(id)}"]`);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    const dx = r.left + r.width / 2 - cx;
    const dy = r.top + r.height / 2 - cy;
    const primary = horizontal ? dx : dy;
    const secondary = horizontal ? dy : dx;
    if (Math.sign(primary) !== sign || primary === 0) continue;
    const score = Math.abs(primary) + Math.abs(secondary) * 2;
    if (score < bestScore) { bestScore = score; best = id; }
  }
  if (best) focusPane(best);
}

/* drop a remembered divider position so that axis returns to 50/50 */
export function resetPaneRatio(nodeKey: string): void {
  ratioByNode.delete(nodeKey);
  savePaneRatios();
}

/* divider positions survive a relaunch: they are persisted per axis key in
prefs.paneRatios and re-applied by mountAxis when the tree is built */
export function seedPaneRatios(saved: Record<string, number> | undefined): void {
  for (const [key, pct] of Object.entries(saved ?? {})) {
    if (typeof pct === 'number' && Number.isFinite(pct)) ratioByNode.set(key, clampRatio(pct));
  }
}

/* one write per interaction (not per pointermove); the backend debounces the
actual disk write */
function savePaneRatios(): void {
  const ratios: Record<string, number> = {};
  for (const [key, pct] of ratioByNode) ratios[key] = Math.round(pct * 100) / 100;
  db.prefs.paneRatios = ratios;
  void api.setPrefs({ paneRatios: ratios });
}

/* draggable boundary between two branches; ResizeObservers refit both sides.
   Position is remembered per axis for the session. */
function wireDivider(divider: HTMLElement, first: HTMLElement, axis: HTMLElement, stacked: boolean, key: string): void {
  let dragging = false;
  const dragClass = stacked ? 'resizing-stacked' : 'resizing-panes';
  divider.addEventListener('pointerdown', e => {
    dragging = true;
    divider.setPointerCapture(e.pointerId);
    document.body.classList.add(dragClass);
  });
  divider.addEventListener('pointermove', e => {
    if (!dragging) return;
    applyDividerPosition(e, axis, first, stacked, key);
  });
  const stop = (): void => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove(dragClass);
    savePaneRatios();
  };
  divider.addEventListener('pointerup', stop);
  divider.addEventListener('pointercancel', stop);
}

function applyDividerPosition(e: PointerEvent, axis: HTMLElement, first: HTMLElement, stacked: boolean, key: string): void {
  const r = axis.getBoundingClientRect();
  const pos = stacked ? e.clientY - r.top : e.clientX - r.left;
  const span = stacked ? r.height : r.width;
  if (span <= 0) return;
  const pct = clampRatio((pos / span) * 100);
  first.style.flex = '0 0 ' + pct + '%';
  ratioByNode.set(key, pct);
}

function clampRatio(pct: number): number {
  return Math.max(MIN_RATIO_PCT, Math.min(MAX_RATIO_PCT, pct));
}

function paneMenu(e: MouseEvent, ids: string[]): void {
  const paneEl = (e.target as HTMLElement).closest('.pane');
  const targetId = paneEl?.getAttribute('data-pane') || ids[0];
  const entries: MenuEntry[] = [
    { label: 'Split right', action: () => void splitTerminalPane(targetId, 'v') },
    { label: 'Split left', action: () => void splitTerminalPane(targetId, 'v', true) },
    { label: 'Split down', action: () => void splitTerminalPane(targetId, 'h') },
    { label: 'Split up', action: () => void splitTerminalPane(targetId, 'h', true) },
  ];
  if (ids.length > 1) entries.push({ label: 'Close pane', action: () => void closeTerminalPane(targetId) });
  openContextMenu(e.clientX, e.clientY, entries);
}

function dividerMenu(e: MouseEvent, key: string, dir: 'v' | 'h'): void {
  openContextMenu(e.clientX, e.clientY, [
    { label: dir === 'v' ? 'Switch to stacked' : 'Switch to side by side', action: () => setNodeDir(key, dir === 'v' ? 'h' : 'v') },
  ]);
}

/* ---------------- remote-held panes (phone watching) ----------------
A pane a remote client is watching is locked for the desktop: its content
blurs and an overlay explains why. Only the watched pane is affected —
other terminals keep working normally. The backend emits the FULL id set on
every watch-set change, so applying it is idempotent. */
const remoteHeld = new Set<string>();

export function setRemoteHeldPanes(ids: string[]): void {
  const next = new Set(ids);
  for (const id of next) remoteHeld.add(id);
  for (const id of Array.from(remoteHeld)) if (!next.has(id)) remoteHeld.delete(id);
  for (const el of document.querySelectorAll<HTMLElement>('.pane[data-pane], .terminal-host[data-tab-id]')) {
    /* split pages carry the id on the .pane wrapper; single-terminal pages
       have no wrapper, so the host itself is the unit that blurs. A host
       that already sits inside a .pane is covered by the wrapper. */
    if (el.classList.contains('terminal-host') && el.closest('.pane')) continue;
    const id = el.classList.contains('pane') ? el.dataset.pane : el.dataset.tabId;
    if (id) applyRemoteHeld(el, remoteHeld.has(id));
  }
}

function applyRemoteHeld(target: HTMLElement, held: boolean): void {
  /* the overlay must sit above the blurred element, not inside it: inside a
     .pane it is a sibling of the host, and a single-terminal host keeps it
     in .mux-body (its parent) for the same reason. */
  const split = target.classList.contains('pane');
  const overlayHost = split ? target : target.parentElement;
  if (!overlayHost) return;
  /* no early return when the class is already set: a tab switch parks the
     host (class survives) but builds a fresh .mux-body, so the overlay has
     to be re-created for the new container */
  target.classList.toggle('remote-held', held);
  let existing: HTMLElement | null = null;
  for (const child of Array.from(overlayHost.children)) {
    if (child.classList.contains('pane-remote-overlay')) { existing = child as HTMLElement; break; }
  }
  if (held && !existing) {
    overlayHost.append(h('div', { class: 'pane-remote-overlay', role: 'status' },
      h('div', { class: 'pane-remote-card' },
        h('span', { class: 'pane-remote-icon' }, ic('phone')),
        h('div', { class: 'pane-remote-copy' },
          h('strong', null, 'Controlled from your phone'),
          h('span', null, 'This terminal is open on your phone. Close it there, or turn off Remote Control to use it here.')))));
  } else if (!held && existing) {
    existing.remove();
  }
  if (held && target.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
}

/* build the DOM for one tree node; leaves host their xterm instance */
function mountAxis(parent: HTMLElement, node: PaneNode): HTMLElement {
  if (node.kind === 'leaf') {
    const live = ensureLive(node.id);
    const pane = h('div', { class: 'pane', 'data-pane': node.id });
    /* a pane that was not on screen before this repaint is new — the result
       of a split — so it grows into place instead of appearing at full size.
       Panes that were already there are left alone: the page around them is
       unchanged, and re-animating them would flash the whole tab. */
    if (newPanes.has(node.id)) pane.classList.add('pane-enter');
    parent.append(pane);
    const move = (targetId: string, side: PaneSide): void => {
      void moveTerminalPane(node.id, targetId, side === 'left' || side === 'right' ? 'v' : 'h', side === 'left' || side === 'top');
    };
    const handle = h('button', {
      class: 'pane-move-handle',
      type: 'button',
      title: 'Drag onto another terminal to move left, right, above or below · arrow keys also move',
      'aria-label': 'Move terminal: drag onto another pane or use arrow keys',
    }, ic('grip'));
    wirePaneDrag(handle, pane, move);
    handle.addEventListener('keydown', e => {
      const sides: Record<string, PaneSide> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'top', ArrowDown: 'bottom' };
      const side = sides[e.key];
      if (!side) return;
      e.preventDefault();
      e.stopPropagation();
      const peers = Array.from(pane.closest('.mux-body')?.querySelectorAll<HTMLElement>('.pane') ?? []);
      const index = peers.indexOf(pane);
      const before = side === 'left' || side === 'top';
      const target = peers[index + (before ? -1 : 1)] ?? peers[index + (before ? 1 : -1)];
      if (target?.dataset.pane) move(target.dataset.pane, side);
    });
    pane.append(handle, live.host); /* moves out of the parking lot */
    observe(pane, live);
    live.host.classList.remove('remote-held');
    if (remoteHeld.has(node.id)) applyRemoteHeld(pane, true);
    return pane;
  }
  const axis = h('div', { class: 'split-axis' + (node.dir === 'h' ? ' stacked' : '') });
  parent.append(axis);
  const first = mountAxis(axis, node.first);
  const divider = h('div', { class: 'pane-divider', title: 'Drag to resize · right-click to switch direction' });
  divider.addEventListener('contextmenu', e => {
    e.preventDefault();
    e.stopPropagation();
    dividerMenu(e, node.key, node.dir);
  });
  axis.append(divider);
  mountAxis(axis, node.second);
  const saved = ratioByNode.get(node.key);
  if (saved != null) first.style.flex = '0 0 ' + saved + '%';
  wireDivider(divider, first, axis, node.dir === 'h', node.key);
  return axis;
}

/* Park a page's panes instead of letting them be discarded with their page.
   `#tabbody` is cleared with innerHTML = '' before every content render, so
   without this the xterm hosts would be orphaned mid-paint and the app would
   have to trust a later ensureLive() to find them again. Detaching them into
   the parking lot first is synchronous and keeps the invariant explicit. */
export function parkTerminalPage(): void {
  if (!parking) return;
  for (const live of lives.values()) {
    if (live.host.isConnected && !parking.contains(live.host)) parking.append(live.host);
  }
}

export function terminalPage(start: PaneNode | string): HTMLElement {
  try {
    const root = h('div', { class: 'terminal-page' });
    const body = h('div', { class: 'mux-body' + (typeof start === 'string' ? '' : ' split') });
    root.append(body);

    const ids = typeof start === 'string' ? [start] : leafIds(start);
    const pageLives = ids.map(id => ensureLive(id));

    /* the panes a split just added (the render registry knows which ones were
       not on screen before this repaint). They grow into place; the panes that
       were already there are untouched. */
    newPanes = new Set(currentNewLeaves());

    /* refresh palette in case the theme toggled since creation */
    for (const live of pageLives) {
      updateTerminalTheme(live.term);
      live.term.options.fontFamily = monoFont();
    }

    if (typeof start === 'string') {
      body.append(pageLives[0].host); /* moves out of the parking lot */
      observe(body, pageLives[0]);
      /* single-terminal pages host the xterm in .mux-body directly, with no
         .pane wrapper: blur the host itself and place the overlay beside it */
      if (remoteHeld.has(pageLives[0].id)) applyRemoteHeld(pageLives[0].host, true);
    } else {
      mountAxis(body, start);
    }

    for (const id of ids) {
      const live = lives.get(id);
      if (!live) continue;
      /* this pane's buffered output was dropped for size: the daemon replays
         its authoritative screen, which beats writing a truncated tail onto a
         screen that moved on without it */
      if (resyncNeeded.delete(id)) {
        pending.delete(id);
        api.attachTab(id);
        continue;
      }
      const buffered = pending.get(id);
      if (buffered) {
        pending.delete(id);
        writeTerminalOutput(live, buffered);
      }
    }

    const focusLive = lives.get(mostRecentPane(ids));
    if (focusLive) {
      requestAnimationFrame(() => {
        try { focusLive.term.focus(); } catch { /* pane gone */ }
        /* mark the pane the split lands on before anything is clicked: the
           inactive-pane dimming and the sidebar's active row both key off
           .pane.focused, and a pane that has never received focusin would
           otherwise read as inactive. focusin refines this from here on. */
        markFocusedPane(focusLive.host, focusLive.id);
      });
    }

    root.addEventListener('contextmenu', e => {
      e.preventDefault();
      e.stopPropagation();
      paneMenu(e, ids);
    });

    return root;
  } catch (error) {
    console.error('[terminalPage] Error creating terminal:', error);
    const errorDiv = h('div', { class: 'page' }, h('p', {}, 'Terminal error: ' + (error instanceof Error ? error.message : String(error))));
    return errorDiv;
  }
}
