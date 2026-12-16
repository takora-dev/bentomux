/* ---------------- settings modal (left menu + section content) ----------------
   Opens as a modal with an internal menu; sections plug into SECTIONS below.
   Ships Appearance, Keybindings, Notifications, and Updates. */

import { h, markup } from '../dom';
import { currentModal, field, openModal } from '../components/modal';
import { selectEl } from '../components/select';
import { openContextMenu, closeContextMenu, contextMenuAnchoredTo } from '../components/menu';
import { toggleSeg } from '../components/toggle';
import { segControl } from '../components/seg';
import { appearanceEffectsControls } from '../components/appearance-effects';
import { applyAppearanceEffects } from '../appearance-effects';
import { ic, IC } from '../icons';
import { db } from '../store';
import { setThemeMode, setPalette, applyPalette, setTerminalFont, setTerminalFontSize, applyBackgrounds, applyTabStripPref, backgroundImageUrl } from '../main';
import { applyMotionPref, motionEnabled, replay, swapContent } from '../motion';
import { accelFor, formatAccel, applyKeyPreset, setShortcuts, KEY_PRESETS, RESERVED_ACCELS, type ActionId, type KeyPresetId, type ReservedAccel } from '../keyboard';
import { PALETTES, CUSTOM_KEYS, DEFAULT_CUSTOM_PALETTE, type CustomPalette, type PaletteName, type AgentHooksStatus, type Prefs, type Backgrounds, type BackgroundSpec, type BackgroundFit } from '../../shared/types';
import { isColor, toHex } from '../../shared/color';
import {
  updateStatus, checkForUpdate, installUpdate, restartApp, onUpdateChange, releaseNotesUrl,
  type UpdatePhase,
} from '../updates';
import { openUrl } from '@tauri-apps/plugin-opener';
import { settingsSectionEntries } from '../plugin/registry';
import { onPluginsChanged } from '../plugin/loader';
import { contributionLabel } from '../plugin/icons';
import { renderTabs } from './tabs';
import { ensureNotifyPermission } from '../notify-permission';
import api from '../../preload/bentomux';

/* persist one pref key and run any immediate side effect; callers repaint
   the modal content afterwards */
function setPref<K extends keyof Prefs>(key: K, value: Prefs[K], apply?: () => void): void {
  db.prefs[key] = value;
  const patch: Prefs = {};
  patch[key] = value;
  void api.setPrefs(patch);
  apply?.();
}

/* muted explanation line under a field */
function hint(text: string): HTMLElement {
  return h('div', { class: 'settings-hint' }, text);
}

const PALETTE_LABELS: Record<PaletteName, string> = {
  default: 'Default',
  catppuccin: 'Catppuccin Latte',
  'catppuccin-frappe': 'Catppuccin Frappé',
  'catppuccin-macchiato': 'Catppuccin Macchiato',
  'catppuccin-mocha': 'Catppuccin Mocha',
  'rose-pine': 'Rosé Pine',
  gruvbox: 'Gruvbox',
  dracula: 'Dracula',
  nord: 'Nord',
  classic: 'Classic',
  eink: 'E-Ink',
  'tokyo-night': 'Tokyo Night',
  'pastel-pixel': 'Pastel Pixel',
  'pi-web': 'Pi Web',
  pixelated: 'Pixelated',
  custom: 'Custom',
};

/* three dots echo the palette's surface / accent / ink so users can
   recognize the theme at a glance without reading the label */
const PALETTE_SWATCH: Record<PaletteName, [string, string, string]> = {
  default: ['#F9FAFB', '#2563EB', '#1F2328'],
  catppuccin: ['#eff1f5', '#1e66f5', '#4c4f69'],
  'catppuccin-frappe': ['#303446', '#8caaee', '#c6d0f5'],
  'catppuccin-macchiato': ['#24273a', '#8aadf4', '#cad3f5'],
  'catppuccin-mocha': ['#1e1e2e', '#89b4fa', '#cdd6f4'],
  'rose-pine': ['#faf4ed', '#286983', '#575279'],
  gruvbox: ['#fbf1c7', '#458588', '#3c3836'],
  dracula: ['#f8f8f2', '#bd93f9', '#282a36'],
  nord: ['#eceff4', '#5e81ac', '#2e3440'],
  classic: ['#fff6e5', '#ffcd75', '#3b2a1f'],
  eink: ['#ffffff', '#000000', '#000000'],
  'tokyo-night': ['#eceef2', '#2e7de9', '#34355a'],
  'pastel-pixel': ['#fdf9f0', '#e5944f', '#5c4a3d'],
  'pi-web': ['#fff9ee', '#6430d8', '#15131b'],
  pixelated: ['#F8F9FC', '#9AA7D4', '#4C5163'],
  custom: ['#11161d', '#58a6ff', '#e6edf3'],
};

const CUSTOM_LABELS: Record<keyof CustomPalette, string> = { bg: 'Background', ink: 'Text', accent: 'Accent' };

function customColors(): CustomPalette {
  return db.prefs.customPalette || DEFAULT_CUSTOM_PALETTE;
}

function paletteSwatch(p: PaletteName): string[] {
  if (p !== 'custom') return PALETTE_SWATCH[p];
  const c = customColors();
  return [c.bg, c.accent, c.ink];
}

/* ---------------- Appearance ---------------- */

function themeIndex(): number {
  if (db.prefs.theme === 'light') return 0;
  if (db.prefs.theme === 'dark') return 1;
  return 2; /* 'system' or undefined */
}

function buildModeSeg(): HTMLElement {
  /* the Theme switch goes through the shared segmented control so the
     sliding thumb is there — a hand-built .seg has no thumb, and the fill
     lives on the thumb.

     setThemeMode() applies the theme itself, so the section does NOT
     repaint: a repaint would replace the control, and the thumb would
     jump to its new place instead of sliding there. */
  const control = segControl([
    { label: 'Light', onClick: () => setThemeMode('light') },
    { label: 'Dark', onClick: () => setThemeMode('dark') },
    { label: 'System', onClick: () => setThemeMode('system') },
  ], themeIndex());
  return control.el;
}

/* three colored dots, shared by the dropdown trigger and the menu rows */
function swatchDots(colors: string[]): HTMLElement {
  return h('span', { class: 'palette-swatch' },
    ...colors.map(c => h('span', { style: 'background:' + c })));
}

function buildPaletteSelect(paint: () => void): HTMLElement {
  const current: PaletteName = (db.prefs.palette as PaletteName) || 'default';
  const btn = h('button', {
    class: 'palette-select', type: 'button', role: 'combobox',
    'aria-label': 'Palette', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
  },
    swatchDots(paletteSwatch(current)),
    h('span', { class: 'palette-name' }, PALETTE_LABELS[current]),
    markup('span', { class: 'ic palette-caret' }, IC.chev));
  btn.addEventListener('click', () => {
    if (contextMenuAnchoredTo(btn)) { closeContextMenu(); return; }
    const r = btn.getBoundingClientRect();
    openContextMenu(r.left, r.bottom + 4, PALETTES.map(p => ({
      label: PALETTE_LABELS[p],
      swatch: paletteSwatch(p),
      hint: p === current ? '✓' : undefined,
      action: () => { setPalette(p); paint(); },
    })), btn, {
      role: 'listbox', id: 'palette-options', selectedIndex: PALETTES.indexOf(current), minWidth: r.width,
      onClose: () => {
        btn.setAttribute('aria-expanded', 'false');
        btn.removeAttribute('aria-controls');
        btn.removeAttribute('aria-activedescendant');
      },
    });
    btn.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-controls', 'palette-options');
  });
  return h('div', { class: 'palette-picker' }, btn,
    current === 'custom' ? buildCustomColors(paint) : null);
}

/* one row per source color: native picker on the left (bundar), hex/rgb
   text field on the right. The text field is the source of truth — the
   picker only ever writes valid hex into it. Neither repaints while the
   user is typing or dragging, or the focused control would be destroyed
   mid-gesture; the picker's own `change` (dialog closed) repaints. */
function buildCustomColors(paint: () => void): HTMLElement {
  const cur = { ...customColors() };
  const wrap = h('div', { class: 'palette-custom' });
  for (const k of CUSTOM_KEYS) {
    const text = h('input', { class: 'color-text', value: cur[k], spellcheck: 'false', 'aria-label': CUSTOM_LABELS[k] + ' hex or rgb' }) as HTMLInputElement;
    const pick = h('input', { type: 'color', class: 'color-pick', value: toHex(cur[k]) || '#000000', 'aria-label': CUSTOM_LABELS[k] + ' color picker' }) as HTMLInputElement;
    const commit = (v: string): void => {
      if (!isColor(v)) { text.value = cur[k]; return; }
      cur[k] = v;
      setPref('customPalette', { ...cur }, applyPalette);
    };
    text.addEventListener('change', () => commit(text.value.trim()));
    pick.addEventListener('input', () => { text.value = pick.value; commit(pick.value); });
    pick.addEventListener('change', () => paint());
    wrap.append(h('div', { class: 'color-row' },
      h('span', { class: 'color-label' }, CUSTOM_LABELS[k]), pick, text));
  }
  wrap.append(hint('One set of colors, used in both light and dark mode. Hex or rgb(r,g,b).'));
  return wrap;
}

/* Curated terminal fonts with guaranteed Unicode box-drawing support.
   Each stack includes fallbacks so missing fonts gracefully degrade. */
const TERM_FONTS: Array<{ label: string; stack: string }> = [
  { label: 'Default', stack: '' },
  { label: 'SF Mono', stack: '"SF Mono", Monaco, Menlo, monospace' },
  { label: 'Menlo', stack: 'Menlo, Monaco, monospace' },
  { label: 'Monaco', stack: 'Monaco, Menlo, monospace' },
  { label: 'Cascadia Code', stack: '"Cascadia Code", "Cascadia Mono", Consolas, monospace' },
  { label: 'Consolas', stack: 'Consolas, "Courier New", monospace' },
  { label: 'JetBrains Mono', stack: '"JetBrains Mono", Menlo, monospace' },
  { label: 'Fira Code', stack: '"Fira Code", "Fira Mono", monospace' },
  { label: 'DejaVu Sans Mono', stack: '"DejaVu Sans Mono", monospace' },
  { label: 'Liberation Mono', stack: '"Liberation Mono", monospace' },
  { label: 'Courier New', stack: '"Courier New", Courier, monospace' },
];

const TERM_FONT_SIZES = [10, 11, 12, 12.5, 13, 14, 15, 16, 18];
const DEFAULT_FONT_SIZE = 12.5;

function buildFontSelect(): HTMLElement {
  const sel = selectEl(
    TERM_FONTS.map(f => [f.stack, f.label]),
    db.prefs.font || '');
  sel.addEventListener('change', () => setTerminalFont(sel.value === '' ? null : sel.value));
  return sel;
}

function buildFontSizeSelect(): HTMLElement {
  const current = db.prefs.fontSize || DEFAULT_FONT_SIZE;
  const opts: Array<[string, string]> = TERM_FONT_SIZES.map(s => [String(s), s === DEFAULT_FONT_SIZE ? s + ' (default)' : String(s)]);
  const sel = selectEl(opts, String(current));
  sel.addEventListener('change', () => {
    const v = parseFloat(sel.value);
    setTerminalFontSize(Number.isFinite(v) ? v : undefined);
  });
  return sel;
}

/* ---------------- Background (zone wallpapers) ---------------- */

const BG_ZONE_LABELS: Array<[keyof Backgrounds, string]> = [
  ['sidebar', 'Sidebar'],
  ['topbar', 'Top bar'],
  ['content', 'Workspace'],
  ['terminal', 'Terminal'],
];

const BG_FITS: Array<[BackgroundFit, string]> = [
  ['cover', 'Cover'],
  ['contain', 'Contain'],
  ['tile', 'Tile'],
];

function currentBackgrounds(): Backgrounds {
  return db.prefs.backgrounds ?? {};
}

/* persist the whole backgrounds object and repaint the shell. Image files no
   zone references anymore are removed so the backgrounds folder cannot grow
   without bound; failures are ignorable (an orphaned file is harmless). */
function setBackgrounds(next: Backgrounds): void {
  const before = new Set(Object.values(currentBackgrounds()).map(s => s?.image).filter((v): v is string => !!v));
  const after = new Set(Object.values(next).map(s => s?.image).filter((v): v is string => !!v));
  db.prefs.backgrounds = next;
  void api.setPrefs({ backgrounds: next });
  void applyBackgrounds();
  for (const name of before) {
    if (!after.has(name)) api.backgroundDelete(name).catch(() => {});
  }
}

/* one zone's editor, laid out as two cards: the image card (preview + actions)
   and the settings card (placement + visual sliders). `redraw` rebuilds just
   the cards (the Area card above must survive); sliders never repaint while
   dragging. */
function buildBackgroundEditor(zone: keyof Backgrounds, redraw: () => void): HTMLElement {
  const cur: BackgroundSpec = { ...(currentBackgrounds()[zone] ?? { image: '' }) };
  const status = h('span', { class: 'bg-status' }, '');

  /* checked: every edit below propagates to all four zones at once (checking
     it copies the current spec immediately, too) */
  const applyAll = h('input', { type: 'checkbox', 'aria-label': 'Apply to all areas' }) as HTMLInputElement;
  applyAll.addEventListener('change', () => {
    if (applyAll.checked && cur.image) commit();
  });

  const commit = (): void => {
    const next = { ...currentBackgrounds() };
    if (cur.image) {
      next[zone] = { ...cur };
      if (applyAll.checked) for (const [z] of BG_ZONE_LABELS) next[z] = { ...cur };
    } else {
      delete next[zone];
    }
    setBackgrounds(next);
  };

  /* the preview img mirrors the live spec (object-position/object-fit/
     transform mirror the background properties the shell uses); the frame
     clips zoom like the zone does and shows a placeholder when empty */
  const previewImg = h('img', { class: 'bg-preview', alt: '' }) as HTMLImageElement;
  const preview = h('div', { class: 'bg-preview-frame' },
    cur.image ? previewImg : h('span', { class: 'bg-preview-empty' }, 'No image selected'));
  if (cur.image) {
    void backgroundImageUrl(cur.image).then(url => { if (url) previewImg.src = url; });
    previewImg.style.objectPosition = `${cur.position?.x ?? 50}% ${cur.position?.y ?? 50}%`;
    previewImg.style.objectFit = (cur.fit ?? 'cover') === 'contain' ? 'contain' : 'cover';
    previewImg.style.transform = `scale(${(cur.scale ?? 100) / 100})`;
  }

  const pick = h('button', { class: 'btn', type: 'button' }, ic('image'), cur.image ? 'Change image…' : 'Choose image…');
  pick.addEventListener('click', () => {
    void api.backgroundPick().then(name => {
      if (!name) return; /* cancelled */
      cur.image = name;
      commit();
      redraw();
    }).catch(e => { status.textContent = String(e); });
  });

  const actions = h('div', { class: 'bg-actions' }, pick, status);
  if (cur.image) {
    const remove = h('button', { class: 'btn ghost', type: 'button' }, ic('trash'), 'Remove');
    remove.addEventListener('click', () => {
      cur.image = '';
      commit();
      redraw();
    });
    actions.append(remove,
      h('label', { class: 'bg-apply-all' }, applyAll, h('span', {}, 'Apply to all areas')));
  }

  const imageCard = h('div', { class: 'bg-card' },
    h('div', { class: 'bg-card-title' }, ic('image'), h('span', {}, 'Background Image')),
    h('div', { class: 'bg-card-sub' }, 'Preview and manage the background image for the selected area.'),
    preview,
    actions);

  if (!cur.image) {
    return h('div', { class: 'bg-columns' }, imageCard);
  }

  const slider = (label: string, min: number, max: number, value: number, suffix: string, onInput: (v: number) => void): HTMLElement => {
    const out = h('span', { class: 'bg-slider-val' }, value + suffix);
    const input = h('input', { type: 'range', class: 'bg-slider', min, max, step: 1, value, 'aria-label': label }) as HTMLInputElement;
    input.addEventListener('input', () => {
      out.textContent = input.value + suffix;
      onInput(Number(input.value));
      commit();
    });
    return h('div', { class: 'bg-row' },
      h('span', { class: 'bg-row-label' }, label), input, out);
  };

  /* free 0–100% sliders per axis, so the position can be set exactly;
     the preview follows the drag without a repaint */
  const posSlider = (label: string, axis: 'x' | 'y'): HTMLElement => {
    const value = Math.round((axis === 'x' ? cur.position?.x : cur.position?.y) ?? 50);
    const out = h('span', { class: 'bg-slider-val' }, value + '%');
    const input = h('input', { type: 'range', class: 'bg-slider', min: 0, max: 100, step: 1, value, 'aria-label': label }) as HTMLInputElement;
    input.addEventListener('input', () => {
      const v = Number(input.value);
      out.textContent = v + '%';
      cur.position = { x: axis === 'x' ? v : (cur.position?.x ?? 50), y: axis === 'y' ? v : (cur.position?.y ?? 50) };
      previewImg.style.objectPosition = `${cur.position.x}% ${cur.position.y}%`;
      commit();
    });
    return h('div', { class: 'bg-row' },
      h('span', { class: 'bg-row-label' }, label), input, out);
  };

  const fitSel = selectEl(BG_FITS, cur.fit ?? 'cover', { 'aria-label': 'Placement' });
  fitSel.addEventListener('change', () => {
    cur.fit = fitSel.value as BackgroundFit;
    previewImg.style.objectFit = cur.fit === 'contain' ? 'contain' : 'cover';
    commit();
  });

  const rows = h('div', { class: 'bg-rows' },
    h('div', { class: 'bg-row' }, h('span', { class: 'bg-row-label' }, 'Placement'), fitSel),
    posSlider('Position X', 'x'),
    posSlider('Position Y', 'y'),
    h('div', { class: 'bg-divide' }),
    slider('Zoom', 20, 300, Math.round(cur.scale ?? 100), '%', v => {
      cur.scale = v;
      previewImg.style.transform = `scale(${v / 100})`;
    }),
    slider('Transparency', 0, 100, Math.round((cur.opacity ?? 1) * 100), '%', v => { cur.opacity = v / 100; }),
    slider('Blur', 0, 30, Math.round(cur.blur ?? 0), 'px', v => { cur.blur = v; }),
    slider('Dimming', 0, 100, Math.round((cur.dim ?? 0) * 100), '%', v => { cur.dim = v / 100; }));

  const settingsCard = h('div', { class: 'bg-card' },
    h('div', { class: 'bg-card-title' }, ic('sliders'), h('span', {}, 'Placement & Visual Settings')),
    h('div', { class: 'bg-card-sub' }, 'Adjust how the image is positioned and displayed.'),
    rows,
    h('div', { class: 'bg-info' }, ic('info'),
      h('span', {}, 'Transparency fades the image into the palette color; dimming darkens it so terminal text stays readable.')));

  return h('div', { class: 'bg-columns' }, imageCard, settingsCard);
}

/* the area being edited lives here, not inside buildBackgroundBlock, because
   a section repaint (which fires right after picking an image) rebuilds the
   whole Appearance section and would otherwise reset the Area select */
let bgZone: keyof Backgrounds = 'sidebar';

function buildBackgroundBlock(_paint: () => void): HTMLElement {
  const zoneSel = selectEl(BG_ZONE_LABELS, bgZone, { 'aria-label': 'Background area' });
  const body = h('div', { class: 'bg-zone-editor' });
  /* the cards redraw only themselves: a full section repaint would rebuild this
     block and drop the Area selection mid-flow (pick image → repaint → Sidebar) */
  const draw = (): void => {
    swapContent(body, buildBackgroundEditor(bgZone, draw));
  };
  zoneSel.addEventListener('change', () => { bgZone = zoneSel.value as keyof Backgrounds; draw(); });
  draw();
  return h('div', { class: 'bg-block' },
    h('div', { class: 'bg-card bg-area-card' },
      h('div', { class: 'bg-card-title' }, ic('image'), h('span', {}, 'Background Area')),
      zoneSel),
    body);
}

function buildAppearanceSection(paint: () => void): HTMLElement {
  return h('div', { class: 'settings-section' },
    field('Theme', buildModeSeg()),
    field('Palette', buildPaletteSelect(paint)),
    appearanceEffectsControls(db.prefs.appearanceEffects,
      next => setPref('appearanceEffects', next, () => applyAppearanceEffects(next))),
    field('Terminal font', buildFontSelect()),
    field('Font size', buildFontSizeSelect()),
    field('Workspace labels', toggleSeg(db.prefs.showTabGroupNames !== false,
      on => setPref('showTabGroupNames', on, renderTabs))),
    hint('Workspace names before their tab groups in the top bar. Hover a group to see its name while labels are hidden.'),
    field('Tab bar', toggleSeg(db.prefs.hideTabStrip !== true,
      on => setPref('hideTabStrip', !on, applyTabStripPref), { labels: ['Hidden', 'Shown'] })),
    hint('The tab strip in the title bar. With it hidden, terminals are still listed per workspace in the pane on the left.'),
    field('Motion', toggleSeg(motionEnabled(db.prefs.motion),
      on => setPref('motion', on, () => applyMotionPref(db.prefs.motion)), { labels: ['Off', 'On'] })),
    hint('Animations for page changes, menus and panes. Turning motion off keeps every change instant. Your system’s reduced-motion setting always wins over this one.'),
    buildBackgroundBlock(paint));
}

/* ---------------- Keybindings ---------------- */

interface KeyAction {
  id: ActionId;
  label: string;
}

const KEY_ACTIONS: KeyAction[] = [
  { id: 'palette', label: 'Open search palette' },
  { id: 'splitDefault', label: 'Split pane right' },
  { id: 'splitAlt', label: 'Split pane down' },
  { id: 'splitLeft', label: 'Split pane left' },
  { id: 'splitUp', label: 'Split pane up' },
  { id: 'focusLeft', label: 'Focus pane left' },
  { id: 'focusRight', label: 'Focus pane right' },
  { id: 'focusUp', label: 'Focus pane up' },
  { id: 'focusDown', label: 'Focus pane down' },
  { id: 'focusPrev', label: 'Focus previous pane' },
  { id: 'focusNext', label: 'Focus next pane' },
  { id: 'historyBack', label: 'History back' },
  { id: 'historyForward', label: 'History forward' },
];

/* which preset the current shortcuts map matches, for the picker. A map that
   matches no preset (or an unknown keyPreset) reads as Custom. */
function currentPreset(): KeyPresetId | 'custom' {
  const overrides = db.prefs.shortcuts;
  if (!overrides || !Object.keys(overrides).length) return 'default';
  const eq = (a: Record<string, string> | undefined, b: Record<string, string>): boolean => {
    const ak = Object.keys(a || {}).sort();
    const bk = Object.keys(b).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    return ak.every(k => (a as Record<string, string>)[k] === b[k]);
  };
  if (eq(overrides, KEY_PRESETS.ghostty)) return 'ghostty';
  if (eq(overrides, KEY_PRESETS.iterm)) return 'iterm';
  return 'custom';
}

function buildPresetRow(paint: () => void): HTMLElement {
  const active = currentPreset();
  const opts: Array<[string, string]> = [
    ['default', 'Bentomux default'],
    ['ghostty', 'Ghostty'],
    ['iterm', 'iTerm2'],
  ];
  if (active === 'custom') opts.push(['custom', 'Custom']);
  const sel = selectEl(opts, active, { 'aria-label': 'Preset' });
  sel.addEventListener('change', () => {
    /* 'custom' is a display-only marker of the current hand-edited state, not
       a preset you can switch back into — ignore picking it */
    if (sel.value === 'custom') return;
    applyKeyPreset(sel.value as KeyPresetId);
    paint();
  });
  /* reset clears every override, so the whole list falls back to Bentomux's
     own defaults and the picker reads 'Bentomux default' again */
  const reset = h('button', { class: 'btn ghost', type: 'button', title: 'Clear all custom bindings' }, 'Reset to default');
  reset.addEventListener('click', () => {
    setShortcuts({}, 'default');
    paint();
  });
  const controls = h('div', { class: 'key-preset-controls' }, sel, reset);
  return h('div', { class: 'settings-section' },
    field('Preset', controls),
    hint('Start from another terminal’s defaults, then fine-tune below. Ghostty binds Cmd+D / Cmd+Shift+D to split and Cmd+Alt+arrows to move focus; tab history and split-left/up are unbound under it. iTerm2 keeps Cmd+[ / Cmd+] for history.'));
}

/* read-only shortcuts the app owns outside the rebindable map, derived from
   RESERVED_ACCELS so the rows shown and the keys a rebind is rejected against
   can never drift apart. Only entries carrying a `row` label are displayed. */
function fixedKeyRows(): Array<[string, string]> {
  return RESERVED_ACCELS
    .filter((r): r is ReservedAccel & { row: string } => !!r.row)
    .map(r => [r.row, formatAccel(r.accel)]);
}

function keyRow(action: KeyAction, paint: () => void): HTMLElement {
  const accel = accelFor(action.id);
  const chip = h('button', {
    class: 'key-chip' + (accel ? '' : ' unbound'),
    type: 'button',
    title: 'Click, then press the new shortcut',
    onclick: () => startKeyCapture(action, chip, paint),
  }, accel ? formatAccel(accel) : 'Unbound');
  /* remove deletes whatever binding the row currently shows — a hand-set
     override or a built-in default — leaving the action unbound. The slot is
     always present (an empty span when the row is already unbound) so every
     chip stays aligned. */
  const remove = h('span', { class: 'key-remove-slot' },
    accel
      ? h('button', {
          class: 'iconbtn key-remove',
          type: 'button',
          title: 'Remove shortcut',
          onclick: () => {
            setShortcuts({ ...(db.prefs.shortcuts || {}), [action.id]: '' }, 'custom');
            paint();
          },
        }, ic('trash'))
      : null);
  return h('div', { class: 'keys-row' },
    h('span', { class: 'keys-label' }, action.label),
    chip,
    remove);
}

function fixedKeyRow(label: string, accel: string): HTMLElement {
  return h('div', { class: 'keys-row' },
    h('span', { class: 'keys-label' }, label),
    h('span', { class: 'key-chip static' }, accel),
    h('span', { class: 'key-remove-slot' }));
}

function accelFromEvent(e: KeyboardEvent): string | null {
  const mods = [
    e.ctrlKey && 'ctrl',
    e.metaKey && 'meta',
    e.altKey && 'alt',
    e.shiftKey && 'shift',
  ].filter((m): m is string => !!m);
  /* at least one modifier, so plain typing can never be bound */
  if (!mods.length) return null;
  return [...mods, e.key.toLowerCase()].join('+');
}

/* the label of whatever already owns `accel`, or null when it is free. Checks
   the other rebindable actions first, then the keys the app reserves outside
   the shortcut map (native menu, fixed terminal keys, hardcoded handlers). */
function accelClash(accel: string, self: ActionId): string | null {
  const other = KEY_ACTIONS.find(o => o.id !== self && accelFor(o.id) === accel);
  if (other) return other.label;
  const reserved = RESERVED_ACCELS.find(r => r.accel === accel);
  return reserved ? reserved.label : null;
}

/* one-shot key capture for rebinding. Listens on window in the capture
   phase so the global shortcut handler (document bubble) never sees the
   keystroke; a pointerdown outside the chip cancels. */
function startKeyCapture(action: KeyAction, chip: HTMLElement, paint: () => void): void {
  chip.classList.add('capturing');
  chip.textContent = 'Press keys…';
  /* one signal owns both listeners, so every exit path below — escape, a
     clash, a click outside, or the chip being rebuilt by paint() — leaves
     nothing listening on the window */
  const capture = new AbortController();
  const cleanup = (): void => capture.abort();
  function onKey(e: KeyboardEvent): void {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') { cleanup(); paint(); return; }
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
    const accel = accelFromEvent(e);
    if (!accel) return;
    cleanup();
    const clash = accelClash(accel, action.id);
    if (clash) {
      chip.classList.remove('capturing');
      chip.textContent = 'Used by \u201C' + clash + '\u201D';
      setTimeout(paint, 1400);
      return;
    }
    setShortcuts({ ...(db.prefs.shortcuts || {}), [action.id]: accel }, 'custom');
    paint();
  }
  function onOutside(e: PointerEvent): void {
    if (e.target === chip) return;
    cleanup();
    paint();
  }
  const opts = { capture: true, signal: capture.signal };
  window.addEventListener('keydown', onKey, opts);
  window.addEventListener('pointerdown', onOutside, opts);
}

function buildKeysSection(paint: () => void): HTMLElement {
  const rows = h('div', { class: 'keys-list' });
  for (const a of KEY_ACTIONS) rows.append(keyRow(a, paint));
  for (const [label, accel] of fixedKeyRows()) rows.append(fixedKeyRow(label, accel));
  return h('div', {},
    buildPresetRow(paint),
    h('div', { class: 'settings-section' },
      rows,
      hint('Click a shortcut, then press the new combination. Escape cancels.')));
}

/* ---------------- Notifications (approval overlay + hooks) ---------------- */

function notifToggle(key: 'notifEnabled' | 'notifSound' | 'notifAgentState', paint: () => void): HTMLElement {
  return toggleSeg(db.prefs[key] !== false, on => setPref(key, on, paint));
}

function buildNotificationsSection(paint: () => void): HTMLElement {
  const statusLine = h('span', { class: 'settings-hint' }, 'Checking…');
  const testNote = h('span', { class: 'settings-hint' }, '');
  const action = h('button', { class: 'btn ghost', type: 'button' }, '…');
  let current: AgentHooksStatus | null = null;

  const paintStatus = (): void => {
    if (!current) return;
    if (current.error) { action.textContent = 'Retry'; statusLine.textContent = current.error; return; }
    action.textContent = current.installed ? 'Remove hooks' : 'Install hooks';
    statusLine.textContent = current.installed
      ? 'Installed — ' + current.settingsPath
      : 'Not installed';
  };
  action.addEventListener('click', () => {
    if (!current) return;
    const next = current.installed
      ? api.agentHooksUninstall()
      : api.agentHooksInstall();
    void next.then(st => { current = st; paintStatus(); });
  });
  void api.agentHooksStatus().then(st => { current = st; paintStatus(); });

  return h('div', { class: 'settings-section' },
    field('Notifications', notifToggle('notifEnabled', paint)),
    hint('Shows approval requests and plays status sounds when an agent finishes, becomes blocked, or returns to idle. With this off, on-screen notifications are suppressed; phone approvals still work.'),
    field('Notification sound', notifToggle('notifSound', paint)),
    field('Agent state notifications', toggleSeg(db.prefs.notifAgentState !== false, on => {
      setPref('notifAgentState', on, paint);
      if (on) void ensureNotifyPermission();
    })),
    hint('Shows a system notification when an agent goes from working to done, or from working to blocked. Uses the OS notification centre on macOS, Windows, and Linux.'),
    field('Test', h('div', { class: 'hooks-row' },
      h('button', { class: 'btn ghost', type: 'button', onclick: () => {
        testNote.textContent = 'Sending…';
        void ensureNotifyPermission().then(ok => {
          if (!ok) { testNote.textContent = 'Blocked by the OS — see the dialog.'; return; }
          return api.notifyTest()
            .then(() => {
              testNote.textContent = 'Sent. If no banner appears, check Focus / Do Not Disturb and give Bentomux a Banner style in System Settings → Notifications.';
            })
            .catch(e => { testNote.textContent = 'Failed: ' + String(e); });
        });
      } }, 'Send test notification'),
      testNote)),
    field('Approval hooks', h('div', { class: 'hooks-row' }, action, statusLine)),
    hint('Claude Code asks Bentomux for permission decisions, answered in the floating overlay. Requires Node on PATH; agents fail open when Bentomux is closed.'));
}

/* ---------------- Updates ---------------- */

const PHASE_LABEL: Record<UpdatePhase, string> = {
  idle:        'Not checked yet',
  checking:    'Checking for updates…',
  current:     'You’re up to date',
  available:   'Update available',
  downloading: 'Downloading update…',
  ready:       'Ready to install',
  error:       'Check failed',
};

const PHASE_TONE: Record<UpdatePhase, string> = {
  idle:        '',
  checking:    '',
  current:     'ok',
  available:   'accent',
  downloading: 'accent',
  ready:       'ok',
  error:       'danger',
};

/* human-readable byte size for the progress detail line */
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

function buildUpdatesSection(paint: () => void): HTMLElement {
  const badge       = h('span', { class: 'update-badge' }, '') as HTMLElement;
  const title       = h('div', { class: 'update-status-title' }, '') as HTMLElement;
  const detail      = h('div', { class: 'update-status-detail' }, '') as HTMLElement;

  const barFill     = h('div', { class: 'update-progress-fill' }) as HTMLElement;
  const bar         = h('div', { class: 'update-progress-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, barFill) as HTMLElement;
  const barPct      = h('span', { class: 'update-progress-pct' }, '') as HTMLElement;
  const progressWrap = h('div', { class: 'update-progress' }, h('div', { class: 'update-progress-track' }, bar), barPct) as HTMLElement;

  const checkBtn    = h('button', { class: 'btn', type: 'button' }, ic('refresh'), h('span', {}, 'Check now')) as HTMLButtonElement;
  const actionBtn   = h('button', { class: 'btn primary', type: 'button', style: 'display:none' }, '') as HTMLButtonElement;
  const fallback    = h('a', { class: 'settings-hint', href: '#', style: 'display:none' }, 'Open release page') as HTMLAnchorElement;
  /* always-visible: the tag page is where the release body lives, so this is
     the one link that works whether or not an update was found */
  const notesLink   = h('a', { class: 'update-notes-link', href: '#', target: '_blank', rel: 'noreferrer' }, 'Release notes') as HTMLAnchorElement;
  let unsub: (() => void) | null = null;

  function paintStatus(): void {
    const s = updateStatus;
    const pct = Math.max(0, Math.min(100, s.progress));

    badge.textContent = PHASE_LABEL[s.phase];
    badge.className = 'update-badge' + (PHASE_TONE[s.phase] ? ' ' + PHASE_TONE[s.phase] : '');

    /* headline + supporting line */
    if (s.phase === 'available') {
      title.textContent = 'Bentomux v' + s.available + ' is available';
      detail.textContent = 'Installed: v' + (s.version || '…') + ' — install to update in place.';
    } else if (s.phase === 'downloading') {
      title.textContent = 'Downloading Bentomux v' + s.available;
      detail.textContent = s.total > 0
        ? formatBytes(s.downloaded) + ' of ' + formatBytes(s.total) + ' — keep the app open.'
        : formatBytes(s.downloaded) + ' downloaded…';
    } else if (s.phase === 'ready') {
      title.textContent = 'Bentomux v' + s.available + ' is ready';
      detail.textContent = 'Restart to finish applying the update.';
    } else if (s.phase === 'current') {
      title.textContent = 'You’re on the latest version';
      detail.textContent = 'Installed: v' + (s.version || '…');
    } else if (s.phase === 'error') {
      title.textContent = 'Couldn’t check for updates';
      detail.textContent = s.error;
    } else if (s.phase === 'checking') {
      title.textContent = 'Checking for updates…';
      detail.textContent = 'Installed: v' + (s.version || '…');
    } else {
      title.textContent = 'Not checked yet';
      detail.textContent = 'Installed: v' + (s.version || '…');
    }

    /* progress bar: shown while downloading, and filled on ready */
    const showProgress = s.phase === 'downloading' || s.phase === 'ready';
    progressWrap.style.display = showProgress ? '' : 'none';
    if (showProgress) {
      barFill.style.width = pct + '%';
      bar.setAttribute('aria-valuenow', String(pct));
      barPct.textContent = pct + '%';
    }

    const showInstall = s.phase === 'available';
    const showRestart = s.phase === 'ready';
    const showFallback = s.phase === 'error';

    actionBtn.style.display = (showInstall || showRestart) ? '' : 'none';
    actionBtn.textContent   = showRestart ? 'Restart now' : 'Install update';
    fallback.style.display  = showFallback ? '' : 'none';
    fallback.href           = s.releaseUrl;
    /* prefer the version the user is being offered; otherwise document the one
       they run, which is what "what changed" usually means */
    notesLink.href          = releaseNotesUrl(s.available || s.version);
    checkBtn.disabled       = s.phase === 'checking' || s.phase === 'downloading';
  }

  paintStatus();
  unsub = onUpdateChange(paintStatus);
  /* detach when the section is removed from DOM */
  title.addEventListener('disconnectedCallback', () => unsub?.());

  checkBtn.addEventListener('click', () => { void checkForUpdate(); });
  actionBtn.addEventListener('click', () => {
    if (updateStatus.phase === 'ready') { void restartApp(); }
    else { void installUpdate(); }
  });
  fallback.addEventListener('click', e => { e.preventDefault(); void openUrl(updateStatus.releaseUrl); });
  notesLink.addEventListener('click', e => {
    e.preventDefault();
    void openUrl(releaseNotesUrl(updateStatus.available || updateStatus.version));
  });

  const versionHint = h('div', { class: 'settings-hint update-installed' },
    'Installed: v' + (updateStatus.version || '…'));

  /* keep installed version up to date if it resolved after modal open */
  const unsubVersion = onUpdateChange(() => {
    versionHint.textContent = 'Installed: v' + (updateStatus.version || '…');
  });
  versionHint.addEventListener('disconnectedCallback', () => unsubVersion());

  return h('div', { class: 'settings-section' },
    field('Auto-update',
      toggleSeg(db.prefs.autoUpdate !== false, on => setPref('autoUpdate', on, paint))),
    hint('Check for updates on launch and every 6 hours when enabled.'),
    h('div', { class: 'update-status-card' },
      h('div', { class: 'update-status-head' }, title, badge),
      detail,
      progressWrap,
      h('div', { class: 'update-actions' }, checkBtn, actionBtn, fallback, notesLink)),
    versionHint);
}

/* ---------------- Sessions (the pty host daemon) ---------------- */

/* Panes live in a daemon that outlives the app, which is the point — but it
   also means Cmd+Q no longer stops anything. This is the one place that does.
   The confirm is inline rather than a nested modal: only one modal can be open
   at a time, and this section already lives inside one. */
function buildSessionsSection(_paint: () => void): HTMLElement {
  const row = h('div', { class: 'hooks-row' });
  let armed = false;

  const draw = (): void => {
    row.innerHTML = '';
    if (!armed) {
      row.append(h('button', {
        class: 'btn',
        type: 'button',
        onclick: () => { armed = true; draw(); },
      }, 'Quit and stop all panes'));
      return;
    }
    row.append(
      h('span', { class: 'settings-hint' }, 'Stop every running pane and quit?'),
      h('button', {
        class: 'btn ghost',
        type: 'button',
        onclick: () => { armed = false; draw(); },
      }, 'Cancel'),
      h('button', {
        class: 'btn primary',
        type: 'button',
        onclick: () => { void api.quitApp(true); },
      }, 'Stop and quit'),
    );
  };
  draw();

  return h('div', { class: 'settings-section' },
    hint('Panes run in a background daemon, so quitting or closing Bentomux leaves your agents working. Reopen Bentomux and they are still there.'),
    field('Stop everything', row),
    hint('Stops every pane and the daemon, then quits. Nothing is left running.'));
}

/* ---------------- modal shell ---------------- */

interface SettingsSection {
  id: string;
  label: string;
  icon: keyof typeof IC;
  build: (paint: () => void) => HTMLElement | Promise<HTMLElement>;
}

const SECTIONS: SettingsSection[] = [
  { id: 'appearance', label: 'Appearance', icon: 'lines', build: buildAppearanceSection },
  { id: 'keys', label: 'Keybindings', icon: 'key', build: buildKeysSection },
  { id: 'notifications', label: 'Notifications', icon: 'bell', build: buildNotificationsSection },
  { id: 'sessions', label: 'Sessions', icon: 'term', build: buildSessionsSection },
  /* the plugin studio is the largest section in this modal and most sessions
     never open it, so it is fetched on first paint rather than bundled into
     the app's first-paint chunk */
  {
    id: 'plugins',
    label: 'Plugins',
    icon: 'board',
    build: (paint: () => void) =>
      import('./pluginStudio').then(m => m.buildPluginsSection(paint)),
  },
  { id: 'updates', label: 'Updates', icon: 'gear', build: buildUpdatesSection },
];

/* Plugin-contributed settings sections are appended after the built-ins, so a
   plugin can never displace a section the app itself depends on. */
function allSections(): SettingsSection[] {
  const contributed: SettingsSection[] = settingsSectionEntries().map(entry => ({
    id: `plugin:${entry.contribution.id}`,
    label: contributionLabel(entry.contribution),
    icon: 'board' as keyof typeof IC,
    build: entry.build,
  }));
  return [...SECTIONS, ...contributed];
}

/* Plugin sections carry a `plugin:` id prefix, so the menu can tell them apart
   from the app's own sections and group them under their own heading. */
function isPluginSection(s: SettingsSection): boolean {
  return s.id.startsWith('plugin:');
}

export function openSettingsModal(): void {
  if (currentModal) return; /* one modal at a time — keyboard handler also guards */
  let sections = allSections();
  let activeId = sections[0].id;

  const menuHost = h('div', { class: 'settings-menu' });
  const contentHost = h('div', { class: 'settings-content' });
  let menuItems: Array<{ btn: HTMLElement; id: string }> = [];

  function buildMenu(): void {
    menuHost.innerHTML = '';
    menuItems = [];
    let groupedPlugins = false;
    for (const s of sections) {
      /* the built-ins end with Updates; plugin sections follow. A heading and a
         divider make it obvious where the app's own settings stop and the
         user's installed plugins begin. */
      if (!groupedPlugins && isPluginSection(s)) {
        groupedPlugins = true;
        menuHost.append(
          h('div', { class: 'settings-menu-divide' }),
          h('div', { class: 'nav-label settings-menu-label' }, 'Plugin settings'),
        );
      }
      const btn = h('button', {
        class: 'nav-item',
        type: 'button',
        onclick: () => { if (activeId !== s.id) { activeId = s.id; paint(); } },
      }, ic(s.icon), h('span', {}, s.label));
      menuItems.push({ btn, id: s.id });
      menuHost.append(btn);
    }
    /* The menu items do NOT stagger in.
       A stagger is right for a list the eye follows (a welcome page), but
       the settings menu is a navigation list, not a sequence: the user is
       looking for one item and wants it there now. Staggering six rows by
       24ms each meant the last row was still arriving 210ms after the
       click, and the whole menu was not still until 410ms — measured in
       WKWebView. That reads as lag even though every frame was a clean
       60fps. The menu arrives as one object instead. */
  }

  function paint(): void {
    const section = sections.find(s => s.id === activeId) ?? sections[0];
    const wanted = section.id;
    const built = section.build(paint);
    if (built instanceof HTMLElement) {
      /* the section arrives rather than appearing: the content panel is
         replaced wholesale, and a hard swap reads as a flicker */
      swapContent(contentHost, built);
    } else {
      /* a section that fetches its own module paints a placeholder first, then
         swaps in — unless the user moved on to another section meanwhile */
      swapContent(contentHost, h('p', { class: 'settings-loading' }, 'Loading…'));
      void built.then(el => {
        if (activeId !== wanted) return;
        swapContent(contentHost, el);
      });
    }
    for (const { btn, id } of menuItems) btn.classList.toggle('active', id === activeId);
  }

  buildMenu();
  paint();

  /* installing, enabling, or uninstalling a plugin changes the section list
     while this modal is open — without this the removed plugin's menu entry
     stayed clickable */
  const off = onPluginsChanged(() => {
    sections = allSections();
    if (!sections.some(s => s.id === activeId)) activeId = sections[0].id;
    buildMenu();
    paint();
  });

  const modal = openModal({
    title: 'Settings',
    body: h('div', { class: 'settings-modal' }, menuHost, contentHost),
    onClose: off,
  });
  const dialog = modal.overlay.querySelector('.dialog');
  if (dialog) dialog.classList.add('settings-dialog');
}
