/* ---------------- remote control: dock button + popover ----------------
   Sits next to the settings gear at the bottom of the sidebar. Clicking
   it opens a popover; nothing starts until the explicit Connect, and
   remote is OFF on every app launch (restore_on_startup forces it).
   The panel walks Off → pick tunnel mode (Quick, or Named with a saved
   Cloudflare tunnel token + hostname) → Connect → QR pairing. Remote is
   HTTPS-only via cloudflared — no plain-HTTP LAN path. The pairing URL
   grants FULL CONTROL (type into panes), so the panel warns accordingly.
   The panel is appended to document.body — the sidebar re-renders on
   every runtime status tick, which would otherwise destroy an open panel. */

import { h } from '../dom';
import { segControl } from '../components/seg';
import { field } from '../components/modal';
import { ic } from '../icons';
import type { RemotePairing } from '../../shared/types';
import api from '../../preload/bentomux';

let info: RemotePairing | null = null;
let fetched = false;
let panel: HTMLElement | null = null;
/* every listener the open panel installs hangs off this signal */
let panelDismiss = new AbortController();
let pollTimer = 0;
let pollAttempt = 0;

function updateDockDot(): void {
  const dot = document.querySelector('.sidebar-remote .dock-dot');
  if (dot) dot.classList.toggle('on', !!info?.running);
}

async function refresh(): Promise<void> {
  info = await api.remoteInfo();
  updateDockDot();
  if (panel) paintPanel();
}

/* the trycloudflare URL arrives asynchronously from cloudflared's stderr (takes ~6s) */

/* Single-flight poller. The previous shape started a fresh chain from paintPanel,
   which every tick repaints, so while a tunnel was starting the number of live
   1s poll chains doubled every second — thousands of synchronous remote_info
   invokes hammering the main thread, which is the app "hanging" on remote-on.
   paintPanel may call this on every repaint; it stays one chain either way. */
function ensurePolling(): void {
  if (pollTimer) return;
  const waiting = !!info?.running && !info.urls.length && !info.tunnelError && !info.error;
  if (!waiting || pollAttempt >= 30) { pollAttempt = 0; return; }
  pollTimer = window.setTimeout(() => {
    pollTimer = 0;
    pollAttempt += 1;
    void refresh().then(ensurePolling);
  }, 1000);
}

function stopPolling(): void {
  pollAttempt = 0;
  if (pollTimer) { window.clearTimeout(pollTimer); pollTimer = 0; }
}

async function applyEnabled(on: boolean): Promise<void> {
  if (!on) stopPolling();
  try {
    info = await api.remoteSetEnabled(on);
  } catch (e) {
    if (info) info.error = e instanceof Error ? e.message : String(e);
  }
  updateDockDot();
  if (panel) paintPanel();
  ensurePolling();
}

/* ---------------- dock button (rendered on every sidebar render) ---------------- */

export function remoteDockButton(): HTMLElement {
  if (!fetched) { fetched = true; void refresh(); }
  const btn = h('button', {
    class: 'iconbtn sidebar-remote' + (panel ? ' active' : ''),
    type: 'button',
    title: 'Remote control from phone',
    'aria-label': 'Remote control from phone',
    onclick: () => { if (panel) closePanel(); else openPanel(); },
  }, ic('phone'), h('span', { class: 'dock-dot' + (info?.running ? ' on' : '') }));
  return btn;
}

/* ---------------- popover ---------------- */

function openPanel(): void {
  if (panel) return;
  armed = false;
  armedMode = null;
  panel = h('div', { class: 'remote-pop' });
  document.body.append(panel);
  const anchor = document.querySelector('.sidebar-remote');
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    panel.style.left = Math.round(r.left) + 'px';
    panel.style.bottom = Math.round(window.innerHeight - r.top + 8) + 'px';
  }
  paintPanel();
  const opts = { capture: true, signal: panelDismiss.signal };
  window.addEventListener('pointerdown', onOutside, opts);
  window.addEventListener('keydown', onKey, opts);
}

function closePanel(): void {
  /* The panel leaves at once: it is dismissed by a click outside it, and
     the user is waiting for whatever they clicked. The motion lives on the
     entrance, which is what the eye catches. */
  panel?.remove();
  panel = null;
  /* one signal owns both listeners, so a panel opened twice cannot leave the
     previous one's handlers behind */
  panelDismiss.abort();
  panelDismiss = new AbortController();
  document.querySelector('.sidebar-remote')?.classList.remove('active');
}

/* outside pointerdown (capture) dismisses; the dock button's own click
   then toggles it closed through its handler */
function onOutside(e: PointerEvent): void {
  const t = e.target as Node;
  if (panel?.contains(t)) return;
  if (document.querySelector('.sidebar-remote')?.contains(t)) return;
  closePanel();
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.stopPropagation();
    closePanel();
  }
}

function copyUrl(url: string, btn: HTMLElement): void {
  const done = (): void => {
    btn.textContent = 'Copied';
    setTimeout(() => { btn.textContent = 'Copy URL'; }, 1200);
  };
  void navigator.clipboard.writeText(url).then(done).catch(() => {
    /* clipboard API can be unavailable on file:// — fall back to select+copy */
    const inp = panel?.querySelector('.remote-url') as HTMLInputElement | null;
    if (inp) { inp.select(); document.execCommand('copy'); done(); }
  });
}

/* armed = the panel shows its pre-connect config (On position, backend still
   off). Nothing starts until Connect; armedMode follows the saved tunnel
   config by default and the pills only steer the next Connect. */
let armed = false;
let armedMode: 'quick' | 'named' | null = null;

function currentMode(): 'quick' | 'named' {
  return armedMode ?? (info?.named ? 'named' : 'quick');
}

function paintPanel(): void {
  if (!panel) return;
  panel.innerHTML = '';
  const on = !!info?.enabled;
  panel.append(
    h('div', { class: 'remote-pop-head' },
      h('strong', {}, 'Remote'),
      h('span', { class: 'remote-pop-status' },
        info?.running ? 'running · port ' + info.port : on ? 'starting…' : 'off')),
  );
  if (!info) {
    panel.append(h('div', { class: 'settings-hint' }, 'Loading…'));
    return;
  }

  const body = h('div', { class: 'settings-section' });

  /* the shared segmented control, so the sliding thumb is there — the fill
     lives on the thumb, and a hand-built .seg would show no active state.
     On only arms the panel: nothing starts until Connect. */
  const seg = segControl([
    {
      label: 'Off',
      onClick: () => {
        armed = false;
        stopPolling();
        if (info?.enabled) void applyEnabled(false);
        else paintPanel();
      },
    },
    { label: 'On', onClick: () => { armed = true; paintPanel(); } },
  ], on || armed ? 1 : 0).el;
  body.append(field('Remote control', seg));

  if (on && info.running) paintConnected(body);
  else if (on) paintStarting(body);
  else if (armed) paintConfigure(body);
  else {
    body.append(h('div', { class: 'settings-hint' },
      'Runs a private HTTPS server for your terminals. Stays off every launch until you connect.'));
  }
  panel.append(body);
}

function portField(): HTMLElement {
  const portInput = h('input', { type: 'number', min: '1024', max: '65535', value: info?.port ?? 8765 }) as HTMLInputElement;
  portInput.addEventListener('change', () => {
    const p = parseInt(portInput.value, 10);
    if (Number.isFinite(p)) void api.remoteSetPort(p).then(next => { info = next; updateDockDot(); paintPanel(); });
  });
  return field('Port', portInput);
}

/* pre-connect: pick the tunnel mode, then Connect explicitly */
function paintConfigure(body: HTMLElement): void {
  if (!info) return;
  const mode = currentMode();
  const pills = segControl([
    { label: 'Quick', onClick: () => { armedMode = 'quick'; paintPanel(); } },
    { label: 'Named', onClick: () => { armedMode = 'named'; paintPanel(); } },
  ], mode === 'named' ? 1 : 0).el;
  body.append(field('Tunnel', pills), portField());

  if (mode === 'named') {
    const tokenInput = h('input', {
      type: 'password',
      placeholder: info.named ? 'saved — paste to replace' : 'eyJ… tunnel token',
      autocomplete: 'off',
    }) as HTMLInputElement;
    const hostInput = h('input', {
      type: 'text',
      value: info.tunnelHost ?? '',
      placeholder: 'remote.example.com',
      spellcheck: 'false',
    }) as HTMLInputElement;
    const saveTunnel = h('button', { class: 'btn ghost', type: 'button' }, 'Save');
    /* null = keep the stored value, so saving one field never wipes the other;
       only the explicit remove action clears */
    saveTunnel.addEventListener('click', () => {
      const tok = tokenInput.value.trim() || null;
      const host = hostInput.value.trim() || null;
      void api.remoteSetTunnel(tok, host).then(next => {
        info = next;
        updateDockDot();
        paintPanel();
      });
    });
    const removeBtn = info.named ? h('button', { class: 'btn ghost', type: 'button' }, 'Remove saved config') : null;
    removeBtn?.addEventListener('click', () => {
      void api.remoteSetTunnel('', '').then(next => {
        info = next;
        armedMode = null;
        updateDockDot();
        paintPanel();
      });
    });
    body.append(
      field('Named tunnel token', tokenInput),
      field('Public hostname', h('div', { class: 'remote-urlrow' }, hostInput, saveTunnel)),
      h('div', { class: 'settings-hint' },
        'Stable URL. In the Cloudflare dashboard: Zero Trust → Networks → Tunnels → create a tunnel (checkout shows $0 — pick the free plan), copy its token, then under Routes add a Public Hostname pointing your domain at http://localhost:8765. Paste the token and that hostname here — saving one field leaves the other as stored.',
        removeBtn),
    );
  } else {
    body.append(h('div', { class: 'settings-hint' },
      'Quick tunnel — zero setup, a trycloudflare.com URL that changes every restart.'));
  }

  const ready = mode === 'quick' || info.named;
  const connect = h('button', { class: 'btn primary', type: 'button' }, 'Connect') as HTMLButtonElement;
  connect.disabled = !ready;
  connect.addEventListener('click', () => { void connectNow(mode); });
  body.append(
    h('div', { class: 'remote-urlrow' }, connect),
    h('div', { class: 'settings-hint' },
      ready
        ? 'Nothing runs until Connect. Remote turns off again on every app launch.'
        : 'Save the token and hostname first, then Connect.'),
  );
}

async function connectNow(mode: 'quick' | 'named'): Promise<void> {
  try {
    info = await api.remoteConnect(mode === 'named');
  } catch (e) {
    if (info) info.error = e instanceof Error ? e.message : String(e);
  }
  updateDockDot();
  paintPanel();
  ensurePolling();
}

function paintStarting(body: HTMLElement): void {
  if (!info) return;
  const err = info.tunnelError ?? info.error;
  body.append(h('div', { class: 'settings-hint' }, err ?? 'Starting…'));
  if (err) {
    const retry = h('button', { class: 'btn ghost', type: 'button' }, 'Retry');
    retry.addEventListener('click', () => { void connectNow(currentMode()); });
    body.append(h('div', { class: 'remote-urlrow' }, retry));
  }
  const disconnect = h('button', { class: 'btn ghost', type: 'button' }, 'Disconnect');
  disconnect.addEventListener('click', () => { armed = false; stopPolling(); void applyEnabled(false); });
  body.append(disconnect);
  ensurePolling();
}

function paintConnected(body: HTMLElement): void {
  if (!info) return;
  body.append(portField());
  body.append(h('div', { class: 'settings-hint' },
    info.named
      ? 'Named tunnel — stable URL (https://' + (info.tunnelHost ?? '') + ').'
      : 'Quick tunnel — the URL changes every restart.'));

  /* the tunnel URL (https://…trycloudflare.com) is now THE pairing URL */
  if (info.urls.length && info.qr) {
    const urlInput = h('input', { class: 'remote-url', readonly: true, value: info.urls[0] }) as HTMLInputElement;
    const copyBtn = h('button', { class: 'btn ghost', type: 'button', onclick: () => copyUrl(info!.urls[0], copyBtn) }, 'Copy URL');
    body.append(
      field('Pairing', h('div', { class: 'remote-pair' }, h('img', { src: info.qr, alt: 'Pairing QR code' }))),
      field('Pairing URL', h('div', { class: 'remote-urlrow' }, urlInput, copyBtn)),
    );
    body.append(h('div', { class: 'settings-hint' },
      'Scan to pair. Anyone with this URL has full control — typing, terminals, and agent approvals. Keep it private.'));
  } else if (info.tunnelError) {
    body.append(h('div', { class: 'settings-hint' }, info.tunnelError));
  } else if (info.error) {
    body.append(h('div', { class: 'settings-hint' }, info.error));
  } else {
    /* tunnel URL hasn't arrived yet (cloudflared stderr is async) */
    body.append(h('div', { class: 'settings-hint' }, 'Starting secure tunnel…'));
  }
  ensurePolling();

  const stop = h('button', { class: 'btn ghost', type: 'button' }, 'Stop');
  stop.addEventListener('click', () => { armed = false; stopPolling(); void applyEnabled(false); });
  body.append(h('div', { class: 'remote-urlrow' }, stop));
  body.append(h('div', { class: 'settings-hint' },
    'The local server is loopback-only. Phones connect through the public HTTPS URL above (relayed by Cloudflare) and must present the pairing token.'));
}
