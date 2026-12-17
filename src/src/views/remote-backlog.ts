/* ---------------- remote scrollback backlog ----------------
   The remote phone page only ever receives the pane's visible screen
   (the daemon's vt100 parser cannot read scrollback), so it has nothing
   to scroll. The desktop renderer's xterm buffer holds the full history,
   so this module periodically pushes the lines above the live screen to
   the backend, which attaches them to View frames as `before`. remote.rs
   stores it; the page renders it above the styled screen.
   Always on, deliberately ungated on pairing state: the backend keeps
   server startup and renderer knowledge in lockstep only by race, and an
   idle pane costs one buffer walk per tick with no invoke (its text is
   unchanged). */

import type { Terminal } from '@xterm/xterm';
import api from '../../preload/bentomux';

/* lines of history pushed per pane; enough to read back a long agent run */
const BACKLOG_LINES = 400;
const PUSH_TICK_MS = 2000;

const panes = new Map<string, Terminal>();
const lastPushed = new Map<string, string>();
let timer = 0;

function dumpBacklog(term: Terminal): string {
  const buf = term.buffer.active;
  /* baseY is the first live-screen line: history ends exactly where the
     daemon's snapshot starts, so the two never overlap or gap */
  const end = buf.baseY;
  const start = Math.max(0, end - BACKLOG_LINES);
  let out = '';
  for (let i = start; i < end; i++) {
    const line = buf.getLine(i);
    out += (line ? line.translateToString(true) : '') + '\n';
  }
  /* drop leading blank lines so an idle pane pushes an empty backlog */
  return out.replace(/^\n+/, '');
}

function pushAll(): void {
  for (const [id, term] of panes) {
    const text = dumpBacklog(term);
    if (lastPushed.get(id) === text) continue;
    void api
      .pushRemoteBacklog(id, text)
      .then(() => {
        /* mark only on success, so a failed push is retried next tick */
        lastPushed.set(id, text);
      })
      .catch((e: unknown) => {
        console.warn('[remote-backlog] push failed for', id, e);
      });
  }
}

function startTimer(): void {
  if (timer) return;
  timer = window.setInterval(pushAll, PUSH_TICK_MS);
  /* the first push must not wait two seconds */
  pushAll();
}

/* called from terminal.ts the moment a pane exists — NOT on data chunks:
   an idle pane must still get a backlog or the phone has nothing to scroll */
export function registerRemotePane(paneId: string, term: Terminal): void {
  panes.set(paneId, term);
  startTimer();
  pushAll();
}

/* pane closed: clear the stored backlog so the phone stops seeing it */
export function notePtyExit(paneId: string): void {
  panes.delete(paneId);
  lastPushed.delete(paneId);
  void api.pushRemoteBacklog(paneId, '').catch(() => {});
  if (!panes.size && timer) {
    window.clearInterval(timer);
    timer = 0;
  }
}

/* testing hook */
export function _resetBacklog(): void {
  panes.clear();
  lastPushed.clear();
  if (timer) {
    window.clearInterval(timer);
    timer = 0;
  }
}
