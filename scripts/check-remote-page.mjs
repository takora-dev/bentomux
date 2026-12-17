/* Runs the remote page's inline script against a minimal DOM stub.
   The page is served straight from resources/remote-page.html to a phone, so
   a throw at load time is invisible until someone opens it on a real device:
   the WebSocket simply never opens and the header sits on "connecting…" with
   no error anywhere. `node --check` only parses; this executes.
   Run: npm run check:remote-page */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'resources/remote-page.html'), 'utf8');

const match = html.match(/<script>([\s\S]*?)<\/script>/);
if (!match) fail('no inline <script> found in remote-page.html');
/* hand the checker the pure functions it needs to test on their own */
const source = match[1] + '\n;globalThis.__probe = {'
  + ' openViewer: openViewer, closeViewer: closeViewer, renderFrame: renderFrame,'
  + ' slot: slot, measureGrid: measureGrid, createSession: createSession, FONT: FONT };';

/* every id the page looks up must exist in the markup: a rename that leaves a
   getElementById dangling is the exact failure this file exists for */
const declared = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const used = new Set([...match[1].matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
const missing = [...used].filter((id) => !declared.has(id));
if (missing.length) fail(`script queries ids the page does not declare: ${missing.join(', ')}`);

function mkText(value) {
  const t = mkNode('#text');
  t.nodeType = 3;
  t.nodeValue = value;
  return t;
}

function mkNode(tag) {
  return {
    nodeName: tag.toUpperCase(),
    nodeType: 1,
    childNodes: [],
    parent: null,
    attrs: {},
    className: '',
    style: { cssText: '', display: '', fontSize: '' },
    value: '',
    hidden: false,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 500,
    clientWidth: 360,
    classList: {
      _on: new Set(),
      toggle(name, on) {
        if (on === undefined ? !this._on.has(name) : on) this._on.add(name);
        else this._on.delete(name);
      },
      add(name) { this._on.add(name); },
      remove(name) { this._on.delete(name); },
      contains(name) { return this._on.has(name); }
    },
    addEventListener(type, fn) {
      const list = this.listeners || (this.listeners = {});
      (list[type] || (list[type] = [])).push(fn);
    },
    removeEventListener() {},
    focus() {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    querySelectorAll: () => [],
    append(...kids) {
      for (const kid of kids) {
        if (!kid) continue;
        /* a fragment lands as its children, the way a real DOM does it */
        if (kid.nodeName === '#FRAGMENT') { this.append(...kid.childNodes); kid.childNodes = []; continue; }
        kid.parent = this;
        this.childNodes.push(kid);
      }
    },
    replaceChildren(...kids) {
      this.childNodes = [];
      this.append(...kids);
      (this.ownerDocument || document).mutations.push('replaceChildren');
    },
    insertBefore(kid, ref) {
      const i = this.childNodes.indexOf(ref);
      kid.parent = this;
      this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, kid);
      return kid;
    },
    remove() {
      if (!this.parent) return;
      const i = this.parent.childNodes.indexOf(this);
      if (i >= 0) this.parent.childNodes.splice(i, 1);
    },
    removeChild(kid) {
      const i = this.childNodes.indexOf(kid);
      if (i >= 0) this.childNodes.splice(i, 1);
      return kid;
    },
    get firstChild() { return this.childNodes[0] || null; },
    get nextSibling() {
      if (!this.parent) return null;
      return this.parent.childNodes[this.parent.childNodes.indexOf(this) + 1] || null;
    },
    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      return this.childNodes.map((c) => c.textContent).join('');
    },
    set textContent(v) {
      this.childNodes = [];
      if (v !== '' && v != null) this.append(mkText(String(v)));
      (this.ownerDocument || document).mutations.push('textContent');
    },
    /* the page parses the backend's frame with innerHTML; the stub does the
       same for the handful of tags the sanitizer allows through */
    set innerHTML(v) {
      this.childNodes = [];
      for (const part of String(v).split('<')) {
        if (part[0] === '/') continue;                       // a closing tag
        if (part[0] === undefined) continue;
        const gt = part.indexOf('>');
        if (part[0] === '!') continue;                       // a doctype or comment
        if (gt < 0 || part[0] === '/') { if (part.trim()) this.append(mkText(part)); continue; }
        const n = mkNode(part.slice(0, gt).split(/\s/)[0]);
        const st = /style="([^"]*)"/.exec(part.slice(0, gt));
        if (st) n.setAttribute('style', st[1]);
        this.append(n);
      }
    },
  };
}

const document = {
  mutations: [],
  getElementById: (id) => (declared.has(id) ? (nodes[id] ||= mkNode(id)) : null),
  querySelectorAll: () => [],
  createElement: (tag) => mkNode(tag),
  createTextNode: (v) => mkText(String(v)),
  createDocumentFragment: () => mkNode('#fragment'),
  addEventListener() {},
};
const nodes = {};
const winHandlers = {};
const window_ = {
  innerWidth: 390,          // iPhone 14 portrait
  innerHeight: 844,
  addEventListener: (type, fn) => { winHandlers[type] = fn; },
  confirm: () => true,      /* the close-session button asks before it kills */
};
/* measureGrid probes the font with a span parked on document.body */
document.body = mkNode('body');

let socket = null;
const sent = [];
const timers = [];
/* the page scrolls in a rAF (WebKit #261692), so the checker holds the frame
   callbacks and fires them by hand, in order */
const frames = [];
function flushFrame() {
  const due = frames.splice(0, frames.length);
  for (const fn of due) fn();
  return due.length;
}
new Function(
  'document', 'location', 'WebSocket', 'setTimeout', 'clearTimeout',
  'requestAnimationFrame', 'console', 'globalThis', 'window',
  source,
)(
  document,
  { protocol: 'https:', host: 'x.trycloudflare.com' },
  function WebSocket(url) {
    this.url = url;
    this.readyState = 0;
    this.send = (raw) => sent.push(JSON.parse(raw));
    this.close = () => {};
    socket = this;
  },
  (fn) => { timers.push(fn); return timers.length; },
  () => {},
  (fn) => { frames.push(fn); return frames.length; },
  console,
  globalThis,
  window_,
);

if (!socket) fail('page script ran but never opened a WebSocket — it threw before connect()');

/* the socket is live and the header says so */
socket.readyState = 1;
socket.onopen();
if (node('cstate').textContent !== 'live') fail(`onopen did not set the connection label (got "${node('cstate').textContent}")`);

socket.onmessage({ data: JSON.stringify({
  t: 'panes',
  panes: [
    /* t-1: an agent with no readable log, so the phone offers the terminal */
    { id: 't-1', title: 'x', workspace: 'y', cwd: '/p/y', state: 'idle', runtime: 'qwenpaw' },
    /* t-2: an agent whose log the phone can read */
    { id: 't-2', title: 'z', workspace: 'p', cwd: '/p', state: 'working', runtime: 'pi', agent: 'pi' },
  ],
  workspaces: [
    { id: 'ws-1', name: 'proj' },
  ],
}) });
socket.onmessage({ data: JSON.stringify({ t: 'status', statuses: { 't-1': { state: 'working', runtime: 'qwenpaw' } } }) });
socket.onmessage({ data: 'not json' });
socket.onclose();

/* timers: the grid re-assert is debounced, the checker fires them by hand */
function flushTimers() {
  const due = timers.splice(0, timers.length);
  for (const fn of due) fn();
  return due.length;
}

/* ---------------- the phone claims one session at its own grid ----------
   One session, one watch, one input: the phone is a window onto a terminal
   session, not a mirror of the desktop's layout. The desktop can split
   t-1 and t-2 into panes of one tab — the phone still watches exactly one
   session per switch, and tells the server the grid it wants. */
const { openViewer, closeViewer, renderFrame, slot, measureGrid, createSession } = globalThis.__probe;
/* the phone's one screen, whichever session owns it right now */
const logOf = (id) => slot(id).log;
const scrollOf = () => {
  for (const fn of (slot().log.listeners || {}).scroll || []) fn();
};

/* three panes across two tabs: the desktop's layout is its own business.
   t-4 is a session the desktop has no pane for (phone-created): it may be
   closed from here, the others may not. */
socket.onmessage({ data: JSON.stringify({ t: 'panes', panes: [
  { id: 't-1', tabId: 'tab-a', title: 'pi — build', state: 'working' },
  { id: 't-2', tabId: 'tab-a', title: 'shell', state: null },
  { id: 't-3', tabId: 'tab-b', title: 'other tab', state: null },
  { id: 't-4', tabId: '', title: 'scratch', state: null, unclaimed: true },
] }) });
sent.length = 0;
openViewer('t-1');
const watched = sent.filter((m) => m.t === 'watch').map((m) => m.paneId);
if (watched.join(',') !== 't-1') fail(`opening a session watched ${watched.join(',')}, want only t-1`);
if (node('panes').childNodes.length !== 1) fail(`the viewer built ${node('panes').childNodes.length} slots, want one session`);
/* el() takes varargs, so a slot handed it an array once and rendered the
   literal text "[object HTMLDivElement],[object HTMLPreElement]" instead of
   a title and a terminal. Assert the shape of the slot, not just its count. */
{
  const box = slot('t-1').box;
  const kids = box.childNodes;
  if (kids.length !== 2) fail(`the slot has ${kids.length} children, want a title and a log`);
  if (kids[0].nodeName !== 'DIV' || kids[0].className !== 'ptitle') fail('the slot has no title bar');
  if (kids[0].textContent !== 'pi — build') fail(`the slot is titled ${JSON.stringify(kids[0].textContent)}`);
  if (kids[1].nodeName !== 'PRE' || kids[1] !== slot('t-1').log) fail('the slot does not hold its own terminal');
  if (box.textContent.includes('[object')) fail(`the slot stringified its children: ${box.textContent.slice(0, 60)}`);
}
/* the claim is watch + resize: the resize is the phone's grid — the session
   is resized to fit the phone, and the server answers with a fresh frame */
const claim = lastSent('resize');
if (claim.paneId !== 't-1') fail(`the resize named ${claim.paneId}, want t-1`);
if (!(claim.cols >= 2 && claim.cols <= 500 && claim.rows >= 2 && claim.rows <= 500)) {
  fail(`the claimed grid is ${claim.cols}x${claim.rows}, outside 2..500`);
}
const own = measureGrid();
if (claim.cols !== own.cols || claim.rows !== own.rows) {
  fail(`the claimed grid ${claim.cols}x${claim.rows} is not the phone's own ${own.cols}x${own.rows}`);
}
if (node('viewer').hidden) fail('the session did not open on the terminal');
/* a desktop-owned session cannot be closed from here; an unclaimed one can */
if (!node('vclose').hidden) fail('the close button showed for a session the desktop owns');
openViewer('t-4');
if (node('vclose').hidden) fail('the close button is missing for a phone-created session');
openViewer('t-1');
for (const gone of ['tabs', 'sesswrap', 'sess', 'sbar', 'spick', 'stext', 'ssend']) {
  if (node(gone)) fail(`${gone} is still on the page — the phone is terminal-only`);
}
/* the panes message rebuilds the session list; there is no pill bar — the
   phone moves between sessions through the back button and this list */
socket.onmessage({ data: JSON.stringify({ t: 'panes', panes: [
  { id: 't-1', tabId: 'tab-a', title: 'pi — build', state: 'working' },
  { id: 't-2', tabId: 'tab-a', title: 'shell', state: null },
  { id: 't-3', tabId: 'tab-b', title: 'other tab', state: null },
  { id: 't-4', tabId: '', title: 'scratch', state: null, unclaimed: true },
] }) });
if (node('pills')) fail('the pill bar is still on the page — switching is back-then-list');

/* the view is scrolled, never folded: a 200-column row arrives whole and
   overflows to the right, because a fold would invent line breaks the
   desktop terminal never printed */
if (!/\.plog\{[^}]*overflow:auto/.test(html) || !/\.plog\{[^}]*white-space:pre[;\s]/.test(html)) {
  fail('.plog lost its `white-space:pre` + `overflow:auto` — long rows would wrap again');
}
const long = 'x'.repeat(200);
renderFrame(slot('t-1'), null, long + '\nshort');
const rows = logOf('t-1').childNodes;
if (rows.length !== 3) fail(`a 2-row frame rendered as ${rows.length} nodes`);
if (rows[0].nodeType !== 3 || rows[0].nodeValue !== long) {
  fail(`a long row was rewritten: ${rows[0].nodeType === 3 ? rows[0].nodeValue.length + ' chars' : 'an element'}`);
}
if (rows[1].nodeName !== 'BR') fail('the newline between rows was dropped');
if (rows[2].nodeValue !== 'short') fail(`the second row is ${JSON.stringify(rows[2].nodeValue)}`);

/* colors come from the backend's sanitized html, and only from it */
renderFrame(slot('t-1'), '<span style="color:#0f0">hi</span><script>x</script>', 'ignored');
const painted = logOf('t-1').childNodes;
if (painted.length !== 1 || painted[0].nodeName !== 'SPAN') fail('a styled frame did not render as one span');if (painted[0].getAttribute('style') !== 'color:#0f0') fail(`the color was dropped: ${painted[0].getAttribute('style')}`);
renderFrame(slot('t-1'), '<span style="background:url(javascript:1)">x</span>', 'ignored');
if (logOf('t-1').childNodes[0].getAttribute('style')) fail('a style carrying url() was kept');

/* the renderer-pushed scrollback (`before`) paints above the live screen as
   plain dimmed text — without it the phone has nothing to scroll back
   through, because the wire's screen dump only holds the visible rows.
   (the mock's innerHTML drops text nested in tags, so the screen row here
   is a plain text frame; the html path is covered by the checks above) */
renderFrame(slot('t-1'), null, 'screen-row', 'history line 1\nhistory line 2\n');
const withBefore = logOf('t-1').childNodes;
if (withBefore.length !== 2
  || withBefore[0].nodeName !== 'SPAN'
  || !withBefore[0].className.includes('lbefore')
  || withBefore[0].textContent !== 'history line 1history line 2') {
  fail(`the backlog did not render above the screen: ${withBefore.length} nodes`);
}
if (withBefore[1].nodeValue !== 'screen-row') fail('the screen text was displaced by the backlog');
/* a backlog-only change is a new frame: history scrolling off must repaint
   even when the visible screen text is identical (no rows/cols here — the
   parked-frame tests below do the same to skip the grid guard) */
slot('t-1').sig = null;
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'same', before: 'old\n' }) });
const sigNodes1 = logOf('t-1').textContent;
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'same', before: 'newer\n' }) });
if (!logOf('t-1').textContent.includes('newer') || logOf('t-1').textContent === sigNodes1) {
  fail('a backlog-only change did not repaint the frame');
}

/* an unchanged frame costs nothing: the desktop re-renders an idle pane four
   times a second, and rebuilding the DOM for that is the phone-side lag */
renderFrame(slot('t-1'), null, long + '\nshort');
const afterFirst = logOf('t-1').childNodes;

/* the scroll to the bottom is deferred to the next animation frame. Safari
   paints a DOM change and a scrollTop change in two passes when one task does
   both (WebKit #261692), which showed a block of the new screen cut off; a
   rAF lands after the layout and before the paint, so they stay together. */
flushFrame();
logOf('t-1').scrollTop = 0;
document.mutations.length = 0;
renderFrame(slot('t-1'), null, 'a\nb\nc');
if (document.mutations.length !== 1 || document.mutations[0] !== 'replaceChildren') {
  fail(`a frame made ${document.mutations.length} DOM mutations (${document.mutations.join(', ')}) — WebKit can paint a clear and an append as two different screens`);
}
if (logOf('t-1').scrollTop !== 0) fail('the scroll was applied inside the same task as the DOM change');
if (flushFrame() !== 1) fail('a pinned frame did not schedule exactly one animation frame');
if (logOf('t-1').scrollTop !== logOf('t-1').scrollHeight) {
  fail(`the frame did not reach the bottom: scrollTop ${logOf('t-1').scrollTop}, scrollHeight ${logOf('t-1').scrollHeight}`);
}
/* a user who scrolled up keeps their place: the frame schedules one restore
   of their scrollTop — never the bottom, which would yank the view away
   from the text they were reading */
logOf('t-1').scrollHeight = 900;
logOf('t-1').scrollTop = 200;
scrollOf('t-1');
renderFrame(slot('t-1'), null, 'a\nb\nd');
if (logOf('t-1').scrollTop !== 200) fail('the restore was applied inside the same task as the DOM change');
if (flushFrame() !== 1) fail('an unpinned view did not schedule its scroll restore');
if (logOf('t-1').scrollTop !== 200) fail('an unpinned view lost the reader place');
logOf('t-1').scrollHeight = 0;
logOf('t-1').scrollTop = 0;
scrollOf('t-1');

const frame = JSON.stringify({ t: 'view', paneId: 't-1', text: long + '\nshort' });
socket.onmessage({ data: frame });
const settled = logOf('t-1').childNodes;
socket.onmessage({ data: frame });
if (logOf('t-1').childNodes !== settled) fail('an identical frame rebuilt the DOM');
/* a frame for a pane nobody watches must not land */
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-9', text: 'other' }) });
if (logOf('t-1').textContent !== afterFirst.map((c) => c.textContent).join('')) {
  fail('a frame for another pane replaced the one on screen');
}

/* a finger on the log owns its scroll: while a touch is down, a view frame
   parks instead of rebuilding the DOM under the finger (a mid-gesture
   replaceChildren resets the scroll the user is driving), and the release
   timer renders the newest parked frame */
const touchOn = (id, type, ev) => {
  for (const fn of (logOf(id).listeners || {})[type] || []) fn(ev);
};
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'held\nolder' }) });
const heldDom = logOf('t-1').childNodes;
touchOn('t-1', 'touchstart');
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'held\nnewer' }) });
if (logOf('t-1').childNodes !== heldDom) fail('a frame rebuilt the DOM under an active touch');
touchOn('t-1', 'touchend');
if (flushTimers() < 1) fail('releasing a touch did not schedule the frame flush');
const released = logOf('t-1').childNodes;
if (released.length !== 3 || released[2].nodeValue !== 'newer') {
  fail('the parked frame did not render after release');
}

/* an alternate-screen pane (agent TUI) is scrolled with arrow keys: the log
   holds still and finger scroll leaves as ↑/↓ writes — the same thing the
   desktop wheel does there. A plain pane keeps native scrolling. */
if (!/\.plog\.alt\{overflow:hidden\}/.test(html)) {
  fail('the alt-screen log still scrolls natively (missing .plog.alt rule)');
}
socket.readyState = 1;
socket.onopen();
if (!lastSent('watch')) fail('DEBUG: onopen sent nothing');
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'tui\n', alt: true }) });
if (!logOf('t-1').classList.contains('alt')) fail('an alt-screen frame did not lock the log');
const drag = (from, to) => touchOn('t-1', 'touchmove', {
  preventDefault() {},
  touches: [{ clientY: to }],
});
touchOn('t-1', 'touchstart', { touches: [{ clientY: 200 }] });
drag(200, 172);
const down1 = lastSent('write');
if (down1.paneId !== 't-1' || down1.data !== '\u001b[B') fail(`a drag up the screen sent ${JSON.stringify(down1)}, want \\u001b[B to t-1`);
drag(172, 200);
drag(200, 228);
const up1 = lastSent('write');
if (up1.data !== '\u001b[A') fail(`drags down the screen sent ${JSON.stringify(up1)}, want \\u001b[A`);
touchOn('t-1', 'touchend');
if (flushTimers() < 1) fail('releasing the alt drag did not schedule the frame flush');
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'shell\n', alt: false }) });
if (logOf('t-1').classList.contains('alt')) fail('a plain pane kept the alt lock');
touchOn('t-1', 'touchmove', { preventDefault() {}, touches: [{ clientY: 100 }] });
if (lastSent('write') !== up1) fail('a plain pane turned touch scroll into keystrokes');

/* a TUI that reports mouse events must get wheel events, not arrows: that
   is what the desktop wheel sends it, and an app parsing mouse bytes would
   misread arrow keys as text */
{
  const mine = measureGrid();
  const col = Math.ceil(mine.cols / 2);
  const row = Math.ceil(mine.rows / 2);
  socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'mouse-tui\n', alt: false, mouse: 'sgr' }) });
  touchOn('t-1', 'touchstart', { touches: [{ clientY: 200 }] });
  drag(200, 186);
  const wheelDown = lastSent('write');
  if (wheelDown.data !== `\u001b[<65;${col};${row}M\u001b[<65;${col};${row}m`) {
    fail(`a drag on a mouse TUI sent ${JSON.stringify(wheelDown.data)}, want the SGR wheel-down pair`);
  }
  touchOn('t-1', 'touchend');
  if (flushTimers() < 1) fail('releasing the mouse-TUI drag did not schedule the frame flush');
  socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'mouse-press\n', mouse: 'sgr-press' }) });
  touchOn('t-1', 'touchstart', { touches: [{ clientY: 200 }] });
  drag(200, 214);
  const wheelUp = lastSent('write');
  if (wheelUp.data !== `\u001b[<64;${col};${row}M`) {
    fail(`a drag on a press-only TUI sent ${JSON.stringify(wheelUp.data)}, want the SGR wheel-up press only`);
  }
  touchOn('t-1', 'touchend');
  if (flushTimers() < 1) fail('releasing the press-only drag did not schedule the frame flush');
  socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'shell\n', alt: false }) });
  if (logOf('t-1').classList.contains('alt')) fail('a pane stayed locked after the mouse TUI ended');
}

/* the frame that arrives on a grid the phone did not ask for is bounced:
   something else moved the pty (the previous viewer left), so the phone
   says its grid again instead of painting text written for another size */
{
  const before = slot('t-1').log.childNodes;
  socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'foreign', rows: 80, cols: 24 }) });
  if (slot('t-1').log.textContent.includes('foreign')) fail('a frame written for a foreign grid was painted');
  if (!flushTimers()) fail('a foreign-grid frame did not re-assert the phone grid');
  const again = lastSent('resize');
  const mine = measureGrid();
  if (again.paneId !== 't-1' || again.cols !== mine.cols || again.rows !== mine.rows) {
    fail(`the re-assert asked for ${again.cols}x${again.rows}, want the phone grid ${mine.cols}x${mine.rows}`);
  }
  if (slot('t-1').log.childNodes !== before) fail('the re-assert rebuilt the screen');
}
/* rotating the phone re-derives the grid: font size changes with the
   screen, and the session is resized to the phone's new shape */
logOf('t-1').clientWidth = 844;
window_.innerWidth = 844;
sent.length = 0;
winHandlers.resize();
if (!flushTimers()) fail('rotating did not re-assert the grid');
const rotated = lastSent('resize');
if (rotated.paneId !== 't-1' || rotated.cols <= 45) {
  fail(`rotation did not widen the grid: ${rotated.cols}x${rotated.rows}`);
}
window_.innerWidth = 390;
logOf('t-1').clientWidth = 360;
sent.length = 0;
winHandlers.resize();
flushTimers();

/* the quick keys are the raw sequences a terminal expects: a phone has no
   arrow cluster, and history/cursor movement is most of what a shell user
   reaches for between two commands */
const seqs = [...html.matchAll(/data-seq="&quot;([^&]+)&quot;">([^<]+)</g)]
  .map((m) => [m[2].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)), m[1]]);
const want = {
  'Jump to latest': '\\u001b[1;5F',
  '←': '\\u001b[D', '→': '\\u001b[C', '↑': '\\u001b[A', '↓': '\\u001b[B',
};
for (const [label, code] of Object.entries(want)) {
  if (!seqs.some(([l, c]) => l === label && c === code)) {
    fail(`the ${label} key sends ${seqs.find(([l]) => l === label)?.[1] || 'nothing'}, want ${code}`);
  }
}
if (!seqs.length) fail('the quick key bar has no keys at all');

/* the type field is the only input, and Enter is a carriage return */
socket.readyState = 1;
socket.onopen();
node('tinput').value = 'npm test';
handlersOf('tsend').fire('click');
const typed = lastSent('write');
if (typed.paneId !== 't-1' || typed.data !== 'npm test\r') {
  fail(`the field sent ${JSON.stringify(typed)}, want "npm test\\r" to t-1`);
}
if (node('tinput').value !== '') fail('the field kept the sent text');
node('tinput').value = '';
sent.length = 0;
handlersOf('tsend').fire('click');
if (sent.length) fail('an empty field must not reach the pty');
/* a space is a keystroke, not nothing, so it is not trimmed away */
node('tinput').value = ' ';
sent.length = 0;
handlersOf('tsend').fire('click');
if (lastSent('write').data !== ' \r') fail('a lone space did not reach the pty');

/* a reconnect re-arms the watch it had */
socket.onclose();
sent.length = 0;
socket.readyState = 1;
socket.onopen();
if (!sent.some((m) => m.t === 'watch' && m.paneId === 't-1')) fail('reconnect did not re-arm the watch');
if (sent.some((m) => m.t === 'watch' && m.paneId !== 't-1')) fail('reconnect watched a second session');
if (!sent.some((m) => m.t === 'resize' && m.paneId === 't-1')) fail('reconnect did not re-assert the grid');

/* ---- one session, one input -------------------------------------------
   The keyboard goes to the session on screen — switching sessions is the
   only way to move it, and each switch releases the previous watch. */
sent.length = 0;
openViewer('t-3');
const release = sent.find((m) => m.t === 'unwatch');
if (!release || release.paneId !== 't-1') fail(`switching did not release t-1: ${JSON.stringify(release)}`);
const watches = sent.filter((m) => m.t === 'watch').map((m) => m.paneId);
if (watches.join(',') !== 't-3') fail(`switching watched ${watches.join(',')}, want only t-3`);
if (node('panes').childNodes.length !== 1) fail('the switch left the old session on screen');
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-3', text: 'other tab' }) });
if (!logOf('t-3').textContent.includes('other tab')) fail('the new session did not render');
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'old pane' }) });
if (logOf('t-3').textContent.includes('old pane')) fail('a frame for the released session landed on screen');
/* the desktop and the phone disagreeing about what is on screen is the point:
   a view for t-1 must not disturb the t-3 slot, and vice versa */
node('tinput').value = 'ls';
sent.length = 0;
handlersOf('tsend').fire('click');
if (lastSent('write').paneId !== 't-3') fail(`typing landed on ${lastSent('write').paneId}, want the session on screen`);

/* a session the phone is holding dies on the desktop: the view says so and
   the viewer stays open — the other sessions were never touched */
socket.onmessage({ data: JSON.stringify({ t: 'gone', paneId: 't-3' }) });
if (!logOf('t-3').textContent.includes('Session ended')) fail('a dead session did not say it ended');
if (node('viewer').hidden) fail('the viewer closed itself when the session died');
sent.length = 0;
node('tinput').value = 'x';
handlersOf('tsend').fire('click');
if (sent.length) fail('the typebar typed into a session that is gone');
openViewer('t-1');
if (node('panes').childNodes.length !== 1) fail('switching after a death left the dead slot behind');
if (!lastSent('watch') || lastSent('watch').paneId !== 't-1') fail('switching after a death did not claim the next session');

/* leaving the viewer releases the session and stops talking */
const closedLog = logOf('t-1');
sent.length = 0;
closeViewer();
if (!lastSent('unwatch')) fail('leaving the viewer did not release the pane');
if ('paneId' in lastSent('unwatch')) fail('unwatch named one pane — the phone holds one');
if (node('panes').childNodes.length) fail('closing the viewer left slots behind');
sent.length = 0;
socket.onmessage({ data: JSON.stringify({ t: 'view', paneId: 't-1', text: 'late' }) });
if (closedLog.textContent.includes('late')) fail('a frame landed after the viewer closed');
socket.onmessage({ data: JSON.stringify({ t: 'gone', paneId: 't-1' }) });
if (sent.length) fail('a closed viewer kept talking to the desktop');

/* creating a session from the phone: one message, then the panes push with
   the new id is picked up and shown automatically */
sent.length = 0;
socket.onmessage({ data: JSON.stringify({ t: 'panes', panes: [
  { id: 't-1', tabId: 'tab-a', title: 'pi — build', state: 'working' },
  { id: 't-2', tabId: 'tab-a', title: 'shell', state: null },
], workspaces: [{ id: 'ws-1', name: 'proj' }] }) });
createSession('ws-1');
const made = lastSent('create');
if (made.workspaceId !== 'ws-1' || !(made.cols >= 2 && made.rows >= 2)) {
  fail(`create sent ${JSON.stringify(made)} — want a workspace and the phone grid`);
}
socket.onmessage({ data: JSON.stringify({ t: 'panes', panes: [
  { id: 't-1', tabId: 'tab-a', title: 'pi — build', state: 'working' },
  { id: 't-2', tabId: 'tab-a', title: 'shell', state: null },
  { id: 't-new', tabId: '', title: 'proj', state: null, unclaimed: true },
], workspaces: [{ id: 'ws-1', name: 'proj' }] }) });
if (!sent.some((m) => m.t === 'watch' && m.paneId === 't-new')) fail('the created session was not opened');
if (sent.some((m) => m.t === 'watch' && m.paneId !== 't-new')) fail('opening the created session watched something else');
closeViewer();

console.log('remote-page.html: script executes, socket opens, one session per switch with back-then-list switching and the phone grid asserted, rows scroll instead of folding, typing lands on the session on screen');


/* the page binds its own listeners, so the checker fires them by name */
function handlersOf(id) {
  const list = node(id).listeners || {};
  return { fire: (type) => { for (const fn of list[type] || []) fn(); } };
}
function lastSent(type) {
  for (let i = sent.length - 1; i >= 0; i--) if (sent[i].t === type) return sent[i];
  return fail(`no "${type}" message was sent`);
}
function node(id) { return nodes[id]; }
function fail(msg) {
  console.error(`remote-page.html: ${msg}`);
  process.exit(1);
}
