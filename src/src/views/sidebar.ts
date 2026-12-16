/* ---------------- sidebar (nav + workspaces + one item per terminal pane) ---------------- */

import { h, $, $$, markup } from '../dom';
import { ic, IC } from '../icons';
import { abs, rel } from '../time';
import { ui, type Route, type TabEntry } from '../state';
import { db, branches, runtime, activity, setDb, activeProfile, getProfiles, visibleWorkspaces } from '../store';
import { go } from '../router';
import { render } from '../render';
import { activate, closeTerminalPane, leavesOf, newTerminalTab } from './tabs';
import {
  mostRecentPane,
  primePaneFocus,
  clearTerminalSelections,
} from './terminal';
import { openModal, field } from '../components/modal';
import { enterSwap } from '../motion';
import { closeContextMenu, contextMenuAnchoredTo, openContextMenu, type MenuEntry } from '../components/menu';
import { openSearchModal } from './search';
import { remoteDockButton } from './remote';
import { gitPanelPage, stopPanelPoll, refreshChangesPill } from './gitPanel';
import { dockEntries, sidebarEntries } from '../plugin/registry';
import { ensureActive, pluginAssetUrl } from '../plugin/loader';
import { contributionIcon, contributionLabel } from '../plugin/icons';
import api from '../../preload/bentomux';
import type { WorkspaceProfile } from '../../shared/types';
import { activityStatus, runtimeType, runtimeName, runtimeColor, runtimeIcon, runtimeMetadata, type ActivityStatus } from '../components/runtime-status';

const PANE_INDENT = 24;

/* Patch pane status rows in place for the ~1 Hz runtime-status ticks.
   A full renderSidebar() rebuilds the whole nav (search, workspaces, dock)
   on every tick; this only touches the status/agent spans whose values
   actually changed. Returns true when every changed pane was patched.
   Covers both the expanded sidebar rows and the compact rail's flyout. */
export function patchPaneStatuses(): boolean {
  let patched = true;
  for (const btn of $$('#nav button.workspace-child[data-pane], .ws-flyout button.workspace-child[data-pane]')) {
    const paneId = (btn as HTMLElement).dataset.pane;
    if (!paneId) continue;
    if (!patchPaneRow(btn, paneId)) patched = false;
  }
  return patched;
}

/* one pane row's live fields: status dot, agent name, relative time, active
   marker. Shared by the sidebar list and the compact rail's flyout so both
   stay in step from the same tick without a rebuild. */
function patchPaneRow(btn: HTMLElement, paneId: string): boolean {
  const entry = ui.tabs.find(t => t.route.view === 'terminal' && leavesOf(t).includes(paneId));
  if (!entry) return false;
  const m = paneViewModel({ entry, paneId });
  const iconEl = btn.querySelector('.runtime-icon');
  const metadataEl = btn.querySelector('.workspace-agent');
  const nameEl = btn.querySelector('.workspace-name');
  if (!iconEl || !metadataEl || !(nameEl instanceof HTMLElement)) return false;
  const key = JSON.stringify([m.runtimeType, m.activityStatus, m.gitBranch, m.isActive]);
  if (btn.dataset.metadata !== key) {
    iconEl.replaceWith(runtimeIcon(m.runtimeType, m.isActive));
    metadataEl.replaceWith(runtimeMetadata(m.runtimeType, m.activityStatus, m.gitBranch));
    btn.dataset.metadata = key;
    const color = runtimeColor(m.runtimeType);
    if (color) btn.style.setProperty('--runtime-color', color);
    else btn.style.removeProperty('--runtime-color');
  }
  if (nameEl.textContent !== m.terminalName) nameEl.textContent = m.terminalName;
  nameEl.title = m.terminalName;
  const timeEl = btn.querySelector('.workspace-time');
  if (timeEl instanceof HTMLElement) {
    const ts = activity[paneId] || Date.now();
    const want = rel(ts);
    if (timeEl.textContent !== want) timeEl.textContent = want;
    if (timeEl.getAttribute('data-ts') !== String(ts)) {
      timeEl.setAttribute('data-ts', String(ts));
      timeEl.title = abs(ts);
    }
  }
  /* the focused pane can change without the pane set changing (a split
     focuses its new shell), so the active marker is patched here too */
  btn.classList.toggle('active', m.isActive);
  return true;
}

/* Pointer drag state. HTML5 drag/drop is unreliable inside Tauri WebView. */
let dragWsId: string | null = null;
let dragPointerId: number | null = null;
let dragTargetId: string | null = null;
let dragBelow = false;
let dragMoved = false;
let suppressFolderClick = false;
/* set on every folder pointerdown: whether that press started on the ⋯ dots.
   Chromium (Windows WebView2) retargets the click to the row button as soon as
   the pointer drifts off the dots, so the row must not toggle for that press. */
let pressOnMenu = false;
let dragStartX = 0;
let dragStartY = 0;
let paneDragId: string | null = null;
let paneDragPointerId: number | null = null;
let paneDragTargetId: string | null = null;
let paneDragMoved = false;
let paneDragBelow = false;
let paneDragStartX = 0;
let paneDragStartY = 0;

interface PaneRow {
  entry: TabEntry;
  paneId: string;
}

interface PaneViewModel {
  entry: TabEntry;
  paneId: string;
  isActive: boolean;
  gitBranch: string | null;
  terminalName: string;
  activityStatus: ActivityStatus | null;
  runtimeType: string;
  timestamp: number;
}

/* every terminal pane living under a workspace — a split tab contributes
   one row per pane, so the list follows the terminal count, not the tab count */
function wsPanes(wsId: string): PaneRow[] {
  const rows: PaneRow[] = [];
  for (const t of ui.tabs.filter(t => t.route.view === 'terminal' && t.workspaceId === wsId)) {
    for (const pid of leavesOf(t)) rows.push({ entry: t, paneId: pid });
  }
  return rows;
}

function paneViewModel({ entry, paneId }: PaneRow): PaneViewModel {
  const st = runtime[paneId];
  const detectedRuntime = runtimeType(st?.runtime);
  const isActive = ui.route.view === 'terminal'
    && entry.id === ui.activeTab
    && mostRecentPane(leavesOf(entry)) === paneId;
  return {
    entry,
    paneId,
    isActive,
    gitBranch: branches.get(entry.workspaceId || '') || null,
    terminalName: runtimeName(detectedRuntime),
    activityStatus: activityStatus(detectedRuntime, st?.state),
    runtimeType: detectedRuntime,
    timestamp: activity[paneId] || Date.now(),
  };
}

function isRevealAnimation(ev: Event): boolean {
  return 'animationName' in ev && (ev as { animationName: string }).animationName === 'workspace-reveal';
}

function onRevealEnd(btn: HTMLElement): void {
  btn.addEventListener('animationend', function once(ev: Event) {
    if (!isRevealAnimation(ev)) return;
    btn.classList.remove('reveal');
    btn.removeEventListener('animationend', once);
  });
}

function paneItem(row: PaneRow, pad: number, reveal: boolean = false, draggable: boolean = true): HTMLElement {
  const m = paneViewModel(row);
  const color = runtimeColor(m.runtimeType);
  const close = h('span', {
    class: 'pane-close',
    role: 'button',
    tabindex: '0',
    title: 'Close terminal',
    'aria-label': 'Close terminal',
  }, '×');
  close.addEventListener('click', e => {
    e.stopPropagation();
    void closeTerminalPane(m.paneId);
  });
  close.addEventListener('pointerdown', e => e.stopPropagation());
  close.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    void closeTerminalPane(m.paneId);
  });
  const btn = h('button', {
    class: 'nav-item sub workspace-child' + (m.isActive ? ' active' : '') + (reveal ? ' reveal' : ''),
    style: 'padding-left:' + pad + 'px;' + (color ? '--runtime-color:' + color : ''),
    'data-pane': m.paneId,
    'data-metadata': JSON.stringify([m.runtimeType, m.activityStatus, m.gitBranch, m.isActive]),
    onclick: () => activatePane(m.paneId, m.entry.id),
  },
    h('span', { class: 'workspace-row' },
      runtimeIcon(m.runtimeType, m.isActive),
      h('span', { class: 'workspace-copy' },
        h('span', { class: 'workspace-main' },
          h('span', { class: 'workspace-name', title: m.terminalName }, m.terminalName),
          h('time', { class: 'workspace-time', 'data-ts': String(m.timestamp), title: abs(m.timestamp) }, rel(m.timestamp))),
        runtimeMetadata(m.runtimeType, m.activityStatus, m.gitBranch)),
      close));
  if (draggable) {
    btn.addEventListener('pointerdown', e => startPaneDrag(e, btn, m.paneId));
    btn.addEventListener('pointermove', movePaneDrag);
    btn.addEventListener('pointerup', endPaneDrag);
    btn.addEventListener('pointercancel', finishPaneDrag);
  }
  if (reveal) onRevealEnd(btn);
  return btn;
}

function activatePane(paneId: string, entryId: string): void {
  primePaneFocus(paneId);
  activate(entryId);
}

function clearPaneDropMarks(): void {
  for (const el of $$('.workspace-child.drop-above, .workspace-child.drop-below')) {
    el.classList.remove('drop-above', 'drop-below');
  }
}

function updatePaneDrag(x: number, y: number): void {
  if (!paneDragId) return;
  const target = document.elementFromPoint(x, y)?.closest<HTMLElement>('.workspace-child');
  if (!target || target.dataset.pane === paneDragId) {
    paneDragTargetId = null;
    clearPaneDropMarks();
    return;
  }
  clearPaneDropMarks();
  const bounds = target.getBoundingClientRect();
  paneDragBelow = y > bounds.top + bounds.height / 2;
  target.classList.add(paneDragBelow ? 'drop-below' : 'drop-above');
  paneDragTargetId = target.dataset.pane || null;
}

function finishPaneDrag(): void {
  const sourceId = paneDragId;
  const targetId = paneDragTargetId;
  const below = paneDragBelow;
  paneDragId = null;
  paneDragPointerId = null;
  paneDragTargetId = null;
  paneDragBelow = false;
  clearPaneDropMarks();
  document.body.classList.remove('pane-dragging');
  if (sourceId && targetId && sourceId !== targetId) {
    const moved = ui.tabs.find(t => t.route.view === 'terminal' && leavesOf(t).includes(sourceId));
    if (reorderPane(sourceId, targetId, below) && moved) {
      void api.reorderTabs(
        ui.tabs
          .filter(tab => tab.route.view === 'terminal')
          .map(tab => tab.route.view === 'terminal' ? tab.route.tabId : ''),
      );
      activatePane(sourceId, moved.id);
    }
  }
}

function reorderPane(sourceId: string, targetId: string, below: boolean): boolean {
  const source = ui.tabs.find(t => t.route.view === 'terminal' && leavesOf(t).includes(sourceId));
  const target = ui.tabs.find(t => t.route.view === 'terminal' && leavesOf(t).includes(targetId));
  if (!source || !target || source === target || source.workspaceId !== target.workspaceId) return false;
  const tabs = ui.tabs.filter(t => t.route.view === 'terminal' && t.workspaceId === source.workspaceId);
  const from = tabs.indexOf(source);
  const to = tabs.indexOf(target);
  if (from < 0 || to < 0) return false;
  const [moved] = tabs.splice(from, 1);
  const targetPosition = tabs.indexOf(target);
  tabs.splice(below ? targetPosition + 1 : targetPosition, 0, moved);
  let index = 0;
  ui.tabs = ui.tabs.map(tab => {
    if (tab.route.view !== 'terminal' || tab.workspaceId !== source.workspaceId) return tab;
    return tabs[index++];
  });
  return true;
}

function startPaneDrag(e: PointerEvent, row: HTMLElement, paneId: string): void {
  if (e.button !== 0) return;
  paneDragId = paneId;
  paneDragPointerId = e.pointerId;
  paneDragMoved = false;
  paneDragStartX = e.clientX;
  paneDragStartY = e.clientY;
  row.setPointerCapture(e.pointerId);
}

function movePaneDrag(e: PointerEvent): void {
  if (paneDragPointerId !== e.pointerId || !paneDragId) return;
  if (Math.hypot(e.clientX - paneDragStartX, e.clientY - paneDragStartY) < 5) return;
  paneDragMoved = true;
  document.body.classList.add('pane-dragging');
  updatePaneDrag(e.clientX, e.clientY);
}

function endPaneDrag(e: PointerEvent): void {
  if (paneDragPointerId !== e.pointerId) return;
  if (paneDragMoved) e.preventDefault();
  finishPaneDrag();
}

export function addWorkspaceFlow(): void {
  void api.chooseFolder().then(path => {
    if (!path) return;
    void addWorkspaceAt(path);
  });
}

/* open (or re-activate) a workspace for an already-known path — the shared
   tail of the native picker flow and the Recent Folder submenu */
async function addWorkspaceAt(path: string): Promise<void> {
  setDb(await api.addWorkspace(path));
  const added = findAddedWorkspace(path);
  if (!added) return;
  branches.set(added.id, await api.branchFor(added.path));
  db.prefs.expanded = { ...db.prefs.expanded, [added.id]: true };
  void api.setPrefs({ expanded: db.prefs.expanded });
  renderSidebar();
}

/* ---------------- add-workspace menu (the + in the workspace header) ---------------- */

/* split a path into the folder name plus the directory it sits in; the
   submenu shows the name with the parent as a dim hint so same-named
   folders stay distinguishable */
function pathParts(p: string): { name: string; dir: string } {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  const name = parts.pop() || p;
  const dir = parts.join('/') || '/';
  return { name, dir };
}

function recentEntries(): MenuEntry[] {
  const recents = db.prefs?.recentFolders || [];
  if (!recents.length) return [{ label: 'No recent folders', disabled: true }];
  return recents.map(p => {
    const { name, dir } = pathParts(p);
    return { label: name, hint: dir, title: p, action: () => void addWorkspaceAt(p) };
  });
}

export function openAddWorkspaceMenu(anchor: HTMLElement): void {
  if (contextMenuAnchoredTo(anchor)) { closeContextMenu(); return; }
  const r = anchor.getBoundingClientRect();
  const entries: MenuEntry[] = [
    { label: 'Open Folder', icon: IC.folder, action: () => addWorkspaceFlow() },
    { label: 'Recent Folder', icon: IC.clock, submenu: recentEntries() },
  ];
  openContextMenu(r.left, r.bottom + 4, entries, anchor);
}

function findAddedWorkspace(pickedPath: string) {
  const norm = (s: string): string => s.replace(/[\\/]+$/, '').toLowerCase();
  return db.workspaces.find(w => norm(w.path) === norm(pickedPath));
}

async function performRemoveWorkspace(wsId: string): Promise<void> {
  const nextDb = await api.removeWorkspace(wsId);
  setDb(nextDb);
  const stillExists = nextDb.workspaces.some(w => w.id === wsId);
  if (!stillExists) {
    /* drop local tab entries; main already killed the ptys */
    ui.tabs = ui.tabs.filter(t => !(t.route.view === 'terminal' && t.workspaceId === wsId));
    ui.history = ui.history.filter(id => ui.tabs.some(t => t.id === id));
    ui.future = [];
  }
  ensureSomeActiveTab();
  renderSidebar();
  render();
}

function ensureSomeActiveTab(): void {
  const prof = activeProfile();
  const currentTab = ui.tabs.find(t => t.id === ui.activeTab);
  if (currentTab && currentTab.workspaceId && prof.workspaceIds.includes(currentTab.workspaceId)) {
    return;
  }
  const next = ui.tabs.find(t => t.workspaceId && prof.workspaceIds.includes(t.workspaceId));
  if (next) {
    ui.activeTab = next.id;
    ui.route = next.route;
    return;
  }
  ui.activeTab = null;
  ui.route = { view: 'welcome' };
}

function confirmRemove(ws: { id: string; name: string; path: string }): void {
  const count = wsPanes(ws.id).length;
  const m = openModal({
    title: 'Remove workspace',
    body: h('div', {},
      h('p', { style: 'margin:0 0 6px' }, `Remove “${ws.name}” from Bentomux?`),
      h('p', { style: 'margin:0;color:var(--ink-2)' },
        count ? `${count} open terminal${count > 1 ? 's' : ''} will be closed. The folder itself is not deleted.` : 'The folder itself is not deleted.')),
    footer: h('div', {},
      h('button', { class: 'btn ghost', onclick: () => m.close() }, 'Cancel'),
      h('button', {
        class: 'btn primary',
        onclick: () => { m.close(); void performRemoveWorkspace(ws.id); },
      }, 'Remove')),
  });
}

/* remember each ws's expanded state from the previous render so we can
   detect a fresh expand (false → true) and play the reveal animation only then.
   Initialized lazily on first renderSidebar() because `db` is still undefined
   when this module is first imported (set later via setDb() from main). */
let lastExpanded: Record<string, boolean> | null = null;

/* Pane ids the list has already painted. A pane seen for the first time fades
   and slides in; one that goes away plays the exit animation. null until the
   first paint, so the startup pass never animates. */
let seenPaneIds: Set<string> | null = null;

function navItem(label: string, iconName: keyof typeof IC, view: Route['view']): HTMLElement {
  const active = ui.route.view === view
    || (view === 'agents' && ui.route.view === 'agentDetail');
  return h('button', {
    class: 'nav-item' + (active ? ' active' : ''),
    /* widen to Route so TypeScript doesn't demand the per-view discriminator
       fields (agentId, tabId) we don't use for the simple nav-row case */
    onclick: () => go({ view } as Route),
  }, ic(iconName), h('span', {}, label));
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const SEARCH_SHORTCUT = isMac ? '\u2318K' : 'Ctrl K';

function searchTriggerButton(): HTMLElement {
  return h('button', {
    class: 'nav-item search-trigger',
    type: 'button',
    title: 'Search menus, panes, and tabs (' + (isMac ? '\u2318K' : 'Ctrl+K') + ')',
    'aria-label': 'Open search',
    onclick: () => openSearchModal(),
  },
    ic('search'),
    h('span', {}, 'Search'),
    h('span', { class: 'shortcut' }, SEARCH_SHORTCUT));
}


function settingsGearButton(): HTMLElement {
  return h('button', {
    class: 'iconbtn sidebar-gear',
    type: 'button',
    onclick: () => { void import('./settings').then(m => m.openSettingsModal()); },
    title: 'Open settings',
    'aria-label': 'Open settings',
  }, ic('gear'));
}

/* ---------------- plugin-contributed sidebar rows ----------------
   A plugin row fires its declared command. The command's handler may live in
   a plugin that has not been imported yet — plugin activation is lazy — so
   the click activates first and runs after. */

function pluginSidebarRows(): HTMLElement[] {
  return sidebarEntries().map(entry => {
    const icon = contributionIcon(entry.pluginId, entry.contribution, pluginAssetUrl);
    const label = contributionLabel(entry.contribution);
    return h('button', {
      class: 'nav-item plugin-nav-item',
      type: 'button',
      title: `${label} — ${entry.pluginName}`,
      dataset: { plugin: entry.pluginId, contribution: entry.contribution.id },
      onclick: () => {
        void ensureActive(entry.pluginId).then(ok => {
          if (ok) entry.run();
          else console.warn(`[plugin:${entry.pluginId}] could not activate to run \`${entry.contribution.id}\``);
        });
      },
    }, icon ?? ic('board'), h('span', {}, label));
  });
}

function pluginDockButtons(): HTMLElement[] {
  return dockEntries().map(entry => {
    const icon = contributionIcon(entry.pluginId, entry.contribution, pluginAssetUrl);
    const label = contributionLabel(entry.contribution);
    return h('button', {
      class: 'iconbtn plugin-dock-item',
      type: 'button',
      title: `${label} — ${entry.pluginName}`,
      'aria-label': label,
      dataset: { plugin: entry.pluginId, contribution: entry.contribution.id },
      onclick: () => {
        void ensureActive(entry.pluginId).then(ok => {
          if (ok) entry.run();
        });
      },
    }, icon ?? ic('board'));
  });
}

export function toggleGitPanel(): void {
  clearTerminalSelections();
  ui.gitPanelOpen = !ui.gitPanelOpen;
  document.body.classList.toggle('git-panel-open', ui.gitPanelOpen);
  renderSidebar();
}

function workspaceLabelRow(): HTMLElement {
  const prof = activeProfile();
  return h('div', { class: 'ws-label' },
    h('button', {
      class: 'ws-selector',
      title: 'Switch workspace profile',
      'aria-label': 'Switch workspace profile',
      'aria-haspopup': 'menu',
      onclick: (e: Event) => openProfileMenu(e.currentTarget as HTMLElement),
    },
      h('span', { class: 'ws-profile-name', title: prof.name }, prof.name),
      markup('span', { class: 'ws-chevron', 'aria-hidden': 'true' }, IC.chev)),
    h('button', {
      class: 'ws-add',
      title: 'Add workspace folder',
      'aria-label': 'Add workspace folder',
      'aria-haspopup': 'menu',
      onclick: (e: Event) => openAddWorkspaceMenu(e.currentTarget as HTMLElement),
    }, ic('plus')));
}

function applyNewAppState(nextState: typeof db): void {
  setDb(nextState);
  const prof = activeProfile();
  if (db.activeWorkspaceId && prof.workspaceIds.includes(db.activeWorkspaceId)) {
    db.prefs.expanded = { ...(db.prefs.expanded || {}), [db.activeWorkspaceId]: true };
  }
  const activeTabEntry = ui.tabs.find(t => t.id === ui.activeTab);
  if (!activeTabEntry || !activeTabEntry.workspaceId || !prof.workspaceIds.includes(activeTabEntry.workspaceId)) {
    const nextTab = ui.tabs.find(t => t.workspaceId && prof.workspaceIds.includes(t.workspaceId));
    if (nextTab) {
      activate(nextTab.id);
    } else {
      ui.activeTab = null;
      ui.route = { view: 'welcome' };
      api.setActiveTab(null);
    }
  }
  void refreshChangesPill();
  renderSidebar();
  render();
}

export async function switchProfileFlow(profileId: string): Promise<void> {
  applyNewAppState(await api.switchProfile(profileId));
}

export function openProfileMenu(anchor: HTMLElement): void {
  if (contextMenuAnchoredTo(anchor)) { closeContextMenu(); return; }
  const r = anchor.getBoundingClientRect();
  const profiles = getProfiles();
  const current = activeProfile();

  const profileItems: MenuEntry[] = profiles.map(p => ({
    label: p.name,
    hint: p.id === current.id ? '✓' : undefined,
    action: () => {
      if (p.id !== current.id) {
        void switchProfileFlow(p.id);
      }
    },
  }));

  const entries: MenuEntry[] = [
    ...profileItems,
    { sep: true },
    {
      label: 'New Profile…',
      icon: IC.plus,
      action: () => openNewProfileModal(),
    },
    {
      label: 'Rename Profile…',
      action: () => openRenameProfileModal(current),
    },
  ];

  if (profiles.length > 1) {
    entries.push({
      label: 'Delete Profile',
      action: () => confirmDeleteProfile(current),
    });
  }

  openContextMenu(r.left, r.bottom + 4, entries, anchor);
}

function openNewProfileModal(): void {
  const input = h('input', {
    class: 'input',
    type: 'text',
    placeholder: 'e.g. Freelance, Work, Personal',
    spellcheck: 'false',
  }) as HTMLInputElement;

  const m = openModal({
    title: 'New Workspace Profile',
    body: [
      h('p', { style: 'margin:0 0 10px;color:var(--ink-2)' }, 'Create a new isolated workspace profile.'),
      field('Profile Name', input),
    ],
    footer: h('div', {},
      h('button', { class: 'btn ghost', onclick: () => m.close() }, 'Cancel'),
      h('button', {
        class: 'btn primary',
        onclick: async () => {
          const val = input.value.trim();
          if (!val) return;
          m.close();
          applyNewAppState(await api.createProfile(val));
        },
      }, 'Create Profile')),
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      const btn = m.foot.querySelector('.btn.primary') as HTMLElement | null;
      btn?.click();
    }
  });
}

function openRenameProfileModal(current: WorkspaceProfile): void {
  const input = h('input', {
    class: 'input',
    type: 'text',
    value: current.name,
    spellcheck: 'false',
  }) as HTMLInputElement;

  const m = openModal({
    title: 'Rename Workspace Profile',
    body: [
      field('Profile Name', input),
    ],
    footer: h('div', {},
      h('button', { class: 'btn ghost', onclick: () => m.close() }, 'Cancel'),
      h('button', {
        class: 'btn primary',
        onclick: async () => {
          const val = input.value.trim();
          if (!val || val === current.name) {
            m.close();
            return;
          }
          m.close();
          setDb(await api.renameProfile(current.id, val));
          renderSidebar();
        },
      }, 'Save')),
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      const btn = m.foot.querySelector('.btn.primary') as HTMLElement | null;
      btn?.click();
    }
  });
}

function confirmDeleteProfile(current: WorkspaceProfile): void {
  const m = openModal({
    title: 'Delete Workspace Profile',
    body: h('div', {},
      h('p', { style: 'margin:0 0 6px' }, `Delete workspace profile “${current.name}”?`),
      h('p', { style: 'margin:0;color:var(--ink-2)' },
        'Workspaces and files on disk are not deleted.')),
    footer: h('div', {},
      h('button', { class: 'btn ghost', onclick: () => m.close() }, 'Cancel'),
      h('button', {
        class: 'btn danger',
        onclick: async () => {
          m.close();
          applyNewAppState(await api.deleteProfile(current.id));
        },
      }, 'Delete')),
  });
}

function toggleWorkspaceExpanded(wsId: string, currentlyOpen: boolean): void {
  db.prefs.expanded = { ...(db.prefs.expanded || {}), [wsId]: !currentlyOpen };
  void api.setPrefs({ expanded: db.prefs.expanded });
  db.activeWorkspaceId = wsId;
  void api.setActiveWorkspace(wsId);
  /* clicking a workspace folder also marks it active; re-fetch the titlebar
     Changes pill so +N -N matches the newly-active folder */
  void refreshChangesPill();
  renderSidebar();
}

/* ---------------- pointer drag & drop reordering of workspace folders ---------------- */

function clearRowDropMark(row: HTMLElement): void {
  row.classList.remove('drop-above', 'drop-below');
}

function clearDropMarks(): void {
  for (const el of $$('.folder.drop-above, .folder.drop-below')) {
    clearRowDropMark(el);
  }
}

function markDropTarget(row: HTMLElement, below: boolean): void {
  clearDropMarks();
  row.classList.add(below ? 'drop-below' : 'drop-above');
  dragTargetId = row.dataset.ws || null;
  dragBelow = below;
}

function updateFolderDrag(x: number, y: number): void {
  if (!dragWsId) return;
  const target = document.elementFromPoint(x, y)?.closest('.folder');
  if (!(target instanceof HTMLElement) || target.dataset.ws === dragWsId) {
    dragTargetId = null;
    clearDropMarks();
    return;
  }
  const bounds = target.getBoundingClientRect();
  markDropTarget(target, y > bounds.top + bounds.height / 2);
}

function finishFolderDrag(): void {
  const sourceId = dragWsId;
  const targetId = dragTargetId;
  const below = dragBelow;
  dragWsId = null;
  dragPointerId = null;
  dragTargetId = null;
  clearDropMarks();
  document.body.classList.remove('workspace-dragging');
  if (sourceId && targetId && sourceId !== targetId) {
    void commitWorkspaceReorder(sourceId, targetId, below);
  }
}

function startFolderPointerDrag(e: PointerEvent, row: HTMLElement, wsId: string): void {
  if (e.button !== 0 || (e.target instanceof HTMLElement &&
      e.target.closest('.ws-menu'))) return;
  dragWsId = wsId;
  dragPointerId = e.pointerId;
  dragMoved = false;
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  row.setPointerCapture(e.pointerId);
  e.preventDefault();
}

function moveFolderPointerDrag(e: PointerEvent): void {
  if (dragPointerId !== e.pointerId || !dragWsId) return;
  /* same 5px threshold as pane drags: pointer jitter on a plain click must not
     count as a drag, otherwise the click gets swallowed as a drop */
  if (Math.hypot(e.clientX - dragStartX, e.clientY - dragStartY) < 5) return;
  dragMoved = true;
  document.body.classList.add('workspace-dragging');
  updateFolderDrag(e.clientX, e.clientY);
}

function endFolderPointerDrag(e: PointerEvent): void {
  if (dragPointerId !== e.pointerId) return;
  if (dragMoved) {
    e.preventDefault();
    suppressFolderClick = true;
  }
  finishFolderDrag();
}

/* persist the dragged workspace above/below the drop target */
async function commitWorkspaceReorder(
  dragId: string,
  targetWsId: string,
  below: boolean,
): Promise<void> {
  const ids = db.workspaces.map(w => w.id);
  const from = ids.indexOf(dragId);
  if (from < 0 || !ids.includes(targetWsId)) return;
  ids.splice(from, 1);
  const to = ids.indexOf(targetWsId);
  ids.splice(below ? to + 1 : to, 0, dragId);
  setDb(await api.reorderWorkspaces(ids));
  renderSidebar();
}

/* The chevron's angle per workspace, kept across the sidebar rebuild.
   The nav is rebuilt from scratch on every paint, so a chevron that was
   open would otherwise be recreated already-rotated — the rotation would
   never play, and the row would just jump. Keeping the previous angle
   lets the new chevron start where the old one was and rotate from there. */
const chevronAngles = new Map<string, number>();

function workspaceFolder(ws: { id: string; name: string; path: string }, open: boolean): HTMLElement {
  /* the angle this chevron is coming FROM: the state before this rebuild */
  const fromAngle = chevronAngles.get(ws.id);
  const toAngle = open ? 90 : 0;
  chevronAngles.set(ws.id, toAngle);

  const row = h('button', {
    class: 'folder' + (open ? ' open' : ''),
    title: ws.path,
    'data-ws': ws.id,
    'aria-expanded': open ? 'true' : 'false',
    onclick: () => {
      if (pressOnMenu) return;
      if (suppressFolderClick) {
        suppressFolderClick = false;
        return;
      }
      toggleWorkspaceExpanded(ws.id, open);
    },
  },
    /* the caret is the disclosure affordance; the whole row is the button, so
       it carries aria-expanded rather than the caret being a nested control */
    markup('span', { class: 'ws-chevron', 'aria-hidden': 'true' }, IC.chev),
    markup('span', { class: 'folder-icon' }, IC.folder),
    h('span', { class: 'folder-name' }, ws.name),
    workspaceMenuSpan(ws));

  /* The chevron starts at the angle it had before the rebuild and rotates
     to the new one. A rebuild replaces the element, so without this the
     rotation would never play. */
  if (fromAngle !== undefined && fromAngle !== toAngle) {
    const chev = row.querySelector('.ws-chevron') as HTMLElement;
    chev.style.transform = 'rotate(' + fromAngle + 'deg)';
    chev.style.transition = 'none';
    /* a forced recalc, then the rotation is released on the next frame */
    void chev.offsetWidth;
    requestAnimationFrame(() => {
      chev.style.transition = '';
      chev.style.transform = '';
    });
  }

  row.addEventListener('pointerdown', e => {
    pressOnMenu = e.target instanceof Element && e.target.closest('.ws-menu') != null;
    startFolderPointerDrag(e, row, ws.id);
  });
  row.addEventListener('pointermove', moveFolderPointerDrag);
  row.addEventListener('pointerup', endFolderPointerDrag);
  row.addEventListener('pointercancel', finishFolderDrag);
  return row;
}

async function moveWorkspaceToProfileFlow(wsId: string, targetProfileId: string): Promise<void> {
  try {
    const nextDb = await api.moveWorkspaceToProfile(wsId, targetProfileId);
    applyNewAppState(nextDb);
  } catch (err) {
    console.error('[workspace-profile] failed to move workspace:', err);
  }
}

function openMoveToNewProfileModal(wsId: string): void {
  const input = h('input', {
    class: 'input',
    type: 'text',
    placeholder: 'e.g. Freelance, Work, Personal',
    spellcheck: 'false',
  }) as HTMLInputElement;

  const m = openModal({
    title: 'New Workspace Profile',
    body: [
      h('p', { style: 'margin:0 0 10px;color:var(--ink-2)' }, 'Create a new profile and move project to it.'),
      field('Profile Name', input),
    ],
    footer: h('div', {},
      h('button', { class: 'btn ghost', onclick: () => m.close() }, 'Cancel'),
      h('button', {
        class: 'btn primary',
        onclick: async () => {
          const val = input.value.trim();
          if (!val) return;
          m.close();
          try {
            const newDb = await api.createProfile(val);
            const targetProf = newDb.profiles?.find(p => p.name === val) || newDb.profiles?.[newDb.profiles.length - 1];
            if (targetProf) {
              const movedDb = await api.moveWorkspaceToProfile(wsId, targetProf.id);
              applyNewAppState(movedDb);
            } else {
              applyNewAppState(newDb);
            }
          } catch (err) {
            console.error('[workspace-profile] failed to create and move workspace:', err);
          }
        },
      }, 'Create & Move')),
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      const btn = m.foot.querySelector('.btn.primary') as HTMLElement | null;
      btn?.click();
    }
  });
}

/* ⋯ toggle that opens the per-workspace action menu (new terminal / remove) */
function workspaceMenuSpan(ws: { id: string; name: string; path: string }): HTMLElement {
  const span = h('span', {
    class: 'ws-menu',
    title: 'Workspace actions',
    'aria-label': 'Workspace actions',
    role: 'button',
  }, markup('span', { class: 'ws-menu-icon' }, IC.dots));
  /* pointerdown, not click: the click for this press may land on the parent
     row button instead (see pressOnMenu), which would swallow the menu */
  span.addEventListener('pointerdown', (e: PointerEvent) => {
    if (e.button !== 0) return;
    /* no stopPropagation: the row's pointerdown must still run so it records
       pressOnMenu and skips starting a drag for this press */
    if (contextMenuAnchoredTo(span)) { closeContextMenu(); return; }
    const r = span.getBoundingClientRect();
    const profiles = getProfiles();
    const current = activeProfile();
    const otherProfiles = profiles.filter(p => p.id !== current.id);

    const moveSubmenu: MenuEntry[] = otherProfiles.map(target => ({
      label: target.name,
      action: () => void moveWorkspaceToProfileFlow(ws.id, target.id),
    }));

    if (moveSubmenu.length > 0) {
      moveSubmenu.push({ sep: true });
    }
    moveSubmenu.push({
      label: 'New Profile…',
      icon: IC.plus,
      action: () => openMoveToNewProfileModal(ws.id),
    });

    const entries: MenuEntry[] = [
      { label: 'New terminal', action: () => void newTerminalTab(ws.id) },
      { label: 'Move to Profile', icon: IC.folder, submenu: moveSubmenu },
      { sep: true },
      { label: 'Remove workspace', action: () => confirmRemove(ws) },
    ];
    openContextMenu(r.left, r.bottom + 4, entries, span);
  });
  return span;
}

function renderWorkspaces(): void {
  const newExpanded: Record<string, boolean> = {};
  const nextSeen = new Set<string>();
  for (const ws of visibleWorkspaces()) {
    const open = db.prefs.expanded?.[ws.id] !== false;
    /* reveal only on a true user-driven expand (false → true). A ws we haven't
       seen before is treated as "unknown", not "was-open", so first render and
       brand-new workspaces never animate (avoids the run-once startup flash). */
    const prev = lastExpanded![ws.id];
    const reveal = open && prev === false;
    newExpanded[ws.id] = open;
    const nav = $('#nav');
    nav.append(workspaceFolder(ws, open));
    if (!open) continue;
    const kids = wsPanes(ws.id);
    for (const row of kids) {
      /* a pane the list has not shown before slides in — this is what a split
         (or a new terminal) looks like — while a pane it already knew stays put
         through the ~1 Hz status repaint */
      const fresh = reveal || (seenPaneIds !== null && !seenPaneIds.has(row.paneId));
      nextSeen.add(row.paneId);
      nav.append(paneItem(row, PANE_INDENT, fresh));
    }
    if (!kids.length) nav.append(h('div', { class: 'empty-note' }, 'No terminals'));
  }
  lastExpanded = newExpanded;
  seenPaneIds = nextSeen;
}

/* ---------------- pane rows leaving the list ----------------
   renderSidebar() rebuilds the nav from scratch, which would make a closed
   terminal blink out between two paints. The rows the next paint will not draw
   are detached first and re-inserted where they sat, so they can fold shut
   (.workspace-child.leaving). A row leaves when its pane closed, its tab
   closed, or its workspace collapsed. */

interface LeavingRow {
  el: HTMLElement;
  paneId: string;
  /* the row that sat above it: a pane id, or nothing when it was the first
     row of its workspace */
  anchorPane: string | null;
  wsId: string | null;
  /* measured while the row was still in flow, so the exit keyframes can fold
     it from its real height */
  height: number;
}

function takeLeavingRows(): LeavingRow[] {
  const nav = $('#nav');
  if (!nav) return [];
  /* the pane set the next paint will draw: every pane of every open workspace */
  const staying = new Set<string>();
  for (const ws of visibleWorkspaces()) {
    if (db.prefs.expanded?.[ws.id] === false) continue;
    for (const { paneId } of wsPanes(ws.id)) staying.add(paneId);
  }
  const leaving: LeavingRow[] = [];
  let anchorPane: string | null = null;
  let wsId: string | null = null;
  for (const child of $$(':scope > *', nav)) {
    if (child.classList.contains('folder')) {
      wsId = child.dataset.ws || null;
      anchorPane = null;
      continue;
    }
    const paneId = child.dataset.pane;
    if (!paneId) {
      anchorPane = null;
      continue;
    }
    if (staying.has(paneId)) {
      anchorPane = paneId;
      continue;
    }
    const height = child.offsetHeight;
    child.remove();
    leaving.push({ el: child, paneId, anchorPane, wsId, height });
    /* a row below this one may be leaving too; point it at its own previous
       sibling, which the re-insertion resolves through the ghost map */
    anchorPane = paneId;
  }
  return leaving;
}

/* where a leaving row goes back to: after the sibling it had, or under its
   workspace folder when it was the first row of the group */
function leavingAnchor(nav: HTMLElement, row: LeavingRow, placed: Map<string, HTMLElement>): HTMLElement | null {
  const sibling = row.anchorPane
    ? placed.get(row.anchorPane)
      ?? nav.querySelector<HTMLElement>('.workspace-child[data-pane="' + CSS.escape(row.anchorPane) + '"]')
    : null;
  if (sibling) return sibling;
  if (!row.wsId) return null;
  return nav.querySelector<HTMLElement>('.folder[data-ws="' + CSS.escape(row.wsId) + '"]');
}

function dropLeavingRows(leaving: LeavingRow[]): void {
  if (!leaving.length) return;
  const nav = $('#nav');
  if (!nav) return;
  const placed = new Map<string, HTMLElement>();
  for (const row of leaving) {
    /* a whole workspace may have gone away with it, leaving nothing to anchor
       to: that row is simply gone, with nothing to animate */
    const anchor = leavingAnchor(nav, row, placed);
    if (!anchor) continue;
    const el = row.el;
    el.classList.remove('reveal', 'active', 'drop-above', 'drop-below');
    el.classList.add('leaving');
    /* a ghost must not answer lookups meant for live rows (patchPaneStatuses,
       pane drag targets) nor hold focus */
    el.removeAttribute('data-pane');
    el.setAttribute('aria-hidden', 'true');
    el.style.setProperty('--leaving-h', row.height + 'px');
    el.addEventListener('animationend', (ev: Event) => {
      if ('animationName' in ev && (ev as AnimationEvent).animationName === 'sidebar-row-out') el.remove();
    });
    anchor.after(el);
    placed.set(row.paneId, el);
  }
}

/* ---------------- compact workspace rail ----------------
   With the sidebar minimized (body.pane-hidden) the nav is hidden and only
   the 72px rail is left. Each workspace gets a button there; hovering (or
   focusing) it opens a flyout listing that workspace's terminals, so panes
   stay reachable without expanding the sidebar again. The flyout lives on
   document.body: renderSidebar() runs on every runtime-status tick and would
   otherwise destroy an open flyout. */

let railFlyout: HTMLElement | null = null;
/* one controller per flyout open: aborting it removes the three window
   listeners the flyout installed */
let railDismiss = new AbortController();
let railFlyoutWs: string | null = null;
let railFlyoutAnchor: HTMLElement | null = null;
let railFlyoutList: HTMLElement | null = null;
/* pane ids the flyout's rows were built from; a change here means the rows
   themselves must be rebuilt, everything else is patched in place */
let railFlyoutIds = '';
let railCloseTimer: number | null = null;

const STATUS_RANK: Record<string, number> = { error: 5, waiting: 4, thinking: 3, working: 2, idle: 1 };

/* two-letter mark for the rail button: words → initials, otherwise the first
   two characters. Keeps same-named folders distinguishable at 44px wide. */
function workspaceInitials(name: string): string {
  const parts = name.split(/[\s._-]+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

/* the workspace's loudest pane state, so the rail shows at a glance whether
   something in a collapsed folder is blocked or still working */
function workspaceStatus(wsId: string): string | null {
  let best: string | null = null;
  for (const { paneId } of wsPanes(wsId)) {
    const st = runtime[paneId];
    const status = activityStatus(runtimeType(st?.runtime), st?.state);
    if (!status) continue;
    if (!best || (STATUS_RANK[status] || 0) > (STATUS_RANK[best] || 0)) best = status;
  }
  return best;
}

export function closeRailFlyout(): void {
  if (railCloseTimer != null) { clearTimeout(railCloseTimer); railCloseTimer = null; }
  /* The flyout leaves at once: it is dismissed because the pointer left it
     or another surface took over. The motion lives on the entrance. */
  railFlyout?.remove();
  railFlyout = null;
  railFlyoutWs = null;
  railFlyoutAnchor = null;
  railFlyoutList = null;
  railFlyoutIds = '';
  railDismiss.abort();
}

function scheduleRailClose(): void {
  if (railCloseTimer != null) clearTimeout(railCloseTimer);
  /* grace period: the pointer may be travelling from the rail button into the
     flyout, and closing on pointerleave alone would make that impossible */
  railCloseTimer = window.setTimeout(() => { railCloseTimer = null; closeRailFlyout(); }, 160);
}

function cancelRailClose(): void {
  if (railCloseTimer != null) { clearTimeout(railCloseTimer); railCloseTimer = null; }
}

function onRailKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  closeRailFlyout();
}

/* outside pointerdown (capture) dismisses; the anchor check keeps a click on
   the owning rail button from closing the flyout it just opened */
function onRailOutside(e: PointerEvent): void {
  const t = e.target as Node;
  if (railFlyout?.contains(t)) return;
  if (railFlyoutAnchor?.contains(t)) return;
  closeRailFlyout();
}

function onRailFocusOut(e: FocusEvent): void {
  const next = e.relatedTarget as Node | null;
  if (next && (railFlyout?.contains(next) || railFlyoutAnchor?.contains(next))) return;
  scheduleRailClose();
}

/* the flyout's rows, in the order the workspace's panes appear */
function paintRailFlyoutRows(): void {
  if (!railFlyoutList || !railFlyoutWs) return;
  const rows = wsPanes(railFlyoutWs);
  railFlyoutList.innerHTML = '';
  if (!rows.length) {
    railFlyoutList.append(h('div', { class: 'ws-flyout-empty' }, 'No terminals'));
    return;
  }
  for (const row of rows) railFlyoutList.append(paneItem(row, 8, false, false));
}

function paintRailFlyout(): void {
  if (!railFlyout || !railFlyoutWs) return;
  const ws = db.workspaces.find(w => w.id === railFlyoutWs);
  if (!ws) { closeRailFlyout(); return; }
  const list = h('div', { class: 'ws-flyout-list' });
  /* a row's own handler activates the pane first; by the time the click
     bubbles here the flyout has done its job. The × close button stops
     propagation, so closing a pane leaves the list open. */
  list.addEventListener('click', () => closeRailFlyout());
  railFlyout.innerHTML = '';
  railFlyout.append(
    h('div', { class: 'ws-flyout-head' },
      h('span', { class: 'ws-flyout-name' }, ws.name),
      h('span', { class: 'ws-flyout-path', title: ws.path }, ws.path)),
    list,
    h('div', { class: 'ws-flyout-foot' },
      h('button', {
        class: 'nav-item ws-flyout-new',
        type: 'button',
        onclick: () => { closeRailFlyout(); void newTerminalTab(ws.id); },
      }, ic('plus'), h('span', {}, 'New terminal'))));
  railFlyoutList = list;
  railFlyoutIds = wsPanes(ws.id)
    .map(r => r.paneId + ':' + (branches.get(r.entry.workspaceId || '') || ''))
    .join('\u0000');
  paintRailFlyoutRows();
}

function positionRailFlyout(anchor: HTMLElement): void {
  if (!railFlyout) return;
  const sidebar = $('#sidebar');
  if (!sidebar) return;
  const r = anchor.getBoundingClientRect();
  const fr = railFlyout.getBoundingClientRect();
  const left = Math.max(4, Math.min(sidebar.getBoundingClientRect().right + 6, window.innerWidth - fr.width - 4));
  const top = Math.max(4, Math.min(r.top - 4, window.innerHeight - fr.height - 4));
  railFlyout.style.left = Math.round(left) + 'px';
  railFlyout.style.top = Math.round(top) + 'px';
}

function openRailFlyout(wsId: string, anchor: HTMLElement): void {
  cancelRailClose();
  if (railFlyout && railFlyoutWs === wsId && railFlyoutAnchor === anchor) return;
  closeRailFlyout();
  railFlyoutWs = wsId;
  railFlyoutAnchor = anchor;
  railFlyout = h('div', { class: 'ws-flyout' });
  railFlyout.addEventListener('pointerenter', cancelRailClose);
  railFlyout.addEventListener('pointerleave', scheduleRailClose);
  railFlyout.addEventListener('focusout', onRailFocusOut);
  document.body.append(railFlyout);
  paintRailFlyout();
  positionRailFlyout(anchor);
  /* the flyout is rebuilt on every open, so it owns one controller: aborting
     it in closeRailFlyout removes all three listeners at once */
  railDismiss.abort();
  railDismiss = new AbortController();
  const opts = { capture: true, signal: railDismiss.signal };
  window.addEventListener('keydown', onRailKey, opts);
  window.addEventListener('pointerdown', onRailOutside, opts);
  window.addEventListener('blur', closeRailFlyout, { signal: railDismiss.signal });
}

/* the flyout stays open across renders. Rows are rebuilt only when the pane
   set or a branch name changed (both are baked into the row markup); status,
   agent, and time are patched in place so the row under the pointer is never
   torn out from under it by the ~1 Hz tick. */
function refreshRailFlyout(): void {
  if (!railFlyout || !railFlyoutWs) return;
  if (!railFlyoutAnchor?.isConnected) {
    railFlyoutAnchor = $(`.ws-rail-item[data-ws="${railFlyoutWs}"]`);
  }
  if (!railFlyoutAnchor?.isConnected) { closeRailFlyout(); return; }
  const sig = wsPanes(railFlyoutWs)
    .map(r => r.paneId + ':' + (branches.get(r.entry.workspaceId || '') || ''))
    .join('\u0000');
  if (sig !== railFlyoutIds) {
    railFlyoutIds = sig;
    paintRailFlyoutRows();
  } else {
    for (const btn of $$('button.workspace-child[data-pane]', railFlyoutList ?? railFlyout)) {
      const paneId = btn.dataset.pane;
      if (paneId) patchPaneRow(btn, paneId);
    }
  }
  positionRailFlyout(railFlyoutAnchor);
}

/* click on a rail button: go to that workspace's most recently used terminal.
   An empty workspace has nothing to activate — the flyout's New terminal row
   is the way in. */
function activateWorkspaceTop(wsId: string): void {
  const rows = wsPanes(wsId);
  if (!rows.length) return;
  const top = rows.reduce((a, b) => ((activity[b.paneId] || 0) > (activity[a.paneId] || 0) ? b : a));
  closeRailFlyout();
  activatePane(top.paneId, top.entry.id);
}

function railItem(ws: { id: string; name: string; path: string }): HTMLElement {
  const btn = h('button', {
    class: 'ws-rail-item',
    type: 'button',
    title: ws.name + '\n' + ws.path,
    'aria-label': ws.name,
    'aria-haspopup': 'true',
    'data-ws': ws.id,
    onclick: () => activateWorkspaceTop(ws.id),
  },
    h('span', { class: 'ws-rail-initials' }, workspaceInitials(ws.name)),
    h('span', { class: 'ws-rail-status' }));
  btn.addEventListener('pointerenter', () => openRailFlyout(ws.id, btn));
  btn.addEventListener('pointerleave', scheduleRailClose);
  btn.addEventListener('focus', () => openRailFlyout(ws.id, btn));
  btn.addEventListener('focusout', onRailFocusOut);
  return btn;
}

/* keep the active marker and status dot in step without rebuilding the rail:
   a rebuilt button under the pointer never fires pointerenter again, and the
   flyout would be left anchored to a detached node */
function patchRailItems(rail: HTMLElement): void {
  for (const btn of $$('.ws-rail-item', rail)) {
    const wsId = btn.dataset.ws || '';
    btn.classList.toggle('active', db.activeWorkspaceId === wsId);
    const dot = btn.querySelector('.ws-rail-status');
    if (!(dot instanceof HTMLElement)) continue;
    /* the dot carries the workspace's loudest state as its class; a workspace
       with no terminals has no state and therefore no dot (see .ws-rail-status) */
    const status = workspaceStatus(wsId);
    dot.className = status ? 'ws-rail-status ' + status : 'ws-rail-status';
  }
}

/* the rail is rebuilt only when the workspace set changes; every other tick
   patches in place, like the pane rows above */
let railSignature = '';
let railWired = false;

function renderWsRail(): void {
  const rail = $('#wsRail');
  if (!rail) return;
  /* the rail is the compact-mode surface: expanding the sidebar ends it */
  if (db.prefs.paneHidden !== true) {
    closeRailFlyout();
    rail.innerHTML = '';
    railSignature = '';
    return;
  }
  if (!railWired) {
    railWired = true;
    /* a scrolled rail moves the anchor out from under the flyout */
    rail.addEventListener('scroll', closeRailFlyout);
  }
  const list = visibleWorkspaces();
  const signature = list.map(w => w.id).join('\u0000');
  if (signature !== railSignature) {
    /* a workspace was added, removed, or reordered. Rebuilding the buttons
       swaps the node under the pointer without a pointerleave, so the flyout
       is closed instead of left anchored to a stale button. */
    if (railSignature) closeRailFlyout();
    rail.innerHTML = '';
    const items = list.map(railItem);
    rail.append(...items);
    /* the rail only rebuilds when the workspace list itself changes, so the
       new buttons can arrive with motion — the same way the sidebar's
       workspace rows do */
    for (const item of items) enterSwap(item);
    railSignature = signature;
  }
  patchRailItems(rail);
  refreshRailFlyout();
}

export function renderSidebar(): void {
  if (lastExpanded == null) lastExpanded = { ...(db.prefs?.expanded || {}) };
  const nav = $('#nav');
  /* detach the rows this paint will not draw before the nav is cleared, so
     they can be re-inserted and animated out */
  const leaving = takeLeavingRows();
  nav.innerHTML = '';

  nav.append(searchTriggerButton(), workspaceLabelRow());

  renderWorkspaces();

  if (!visibleWorkspaces().length) nav.append(h('div', { class: 'empty-note' }, 'Add a folder to begin'));

  /* plugin rows sit after the workspace list and before the dock: they are
     the user's own additions, so they read as a section of their own */
  const pluginRows = pluginSidebarRows();
  if (pluginRows.length) {
    nav.append(h('div', { class: 'nav-label plugin-nav-label' }, 'Plugins'), ...pluginRows);
  }

  renderWsRail();
  renderBottomDock();
  renderGitPanel();
  /* last: every anchor the leaving rows use is in the DOM by now */
  dropLeavingRows(leaving);
}

/* Inline bottom actions stay below the scrollable nav/rail in both sidebar
   modes. Theme switching remains in the topbar, outside this live render slot. */
function renderBottomDock(): void {
  const dock = $('#sidebarBottom');
  if (!dock) return;
  dock.innerHTML = '';
  /* Keep the same action order in the expanded row and compact column. */
  dock.append(settingsGearButton(), ...pluginDockButtons(), remoteDockButton());
}

function renderGitPanel(): void {
  /* mirror body class so the .win grid 4th column animates correctly even
     when applyShellPrefs() has not run yet (first paint after a render()). */
  document.body.classList.toggle('git-panel-open', ui.gitPanelOpen);
  const slot = $('#gitPanelBody');
  if (!slot) return;
  if (!ui.gitPanelOpen) {
    /* drop the mounted panel so re-opening fetches instead of showing the
       snapshot from the previous time the panel was up */
    slot.innerHTML = '';
    stopPanelPoll();
    return;
  }
  /* gitPanelPage() returns the same node while the active workspace is
     unchanged, so the 1 Hz runtime-status re-render does not rebuild the
     panel (and re-run its git shellouts) underneath the user. */
  const panel = gitPanelPage();
  if (slot.firstElementChild !== panel) {
    slot.innerHTML = '';
    slot.append(panel);
  }
}
