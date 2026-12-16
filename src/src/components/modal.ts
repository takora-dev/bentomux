/* ---------------- modal (one modal, every use) ---------------- */

import { $, h, type Kid } from '../dom';

export interface Modal {
  close(): void;
  overlay: HTMLElement;
  body: HTMLElement;
  foot: HTMLElement;
}

export let currentModal: Modal | null = null;

export function openModal(opts: { title?: string; body?: HTMLElement | Kid[]; footer?: HTMLElement; onClose?: () => void; size?: 'wide' }): Modal {
  const overlay = h('div', { class: 'overlay' });
  /* `wide` for browsing surfaces — a catalog list or a settings form needs
     room a 440px confirm dialog cannot give. The default stays narrow. */
  const dialog = h('div', { class: 'dialog' + (opts.size === 'wide' ? ' dialog-wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.title || '' });
  if (opts.title) dialog.append(h('div', { class: 'dialog-h' }, opts.title));
  const bodyEl = h('div', { class: 'dialog-b' });
  if (opts.body) {
    const kids = (Array.isArray(opts.body) ? opts.body : [opts.body]).flat(9)
      .filter((k): k is Node | string => k != null && k !== false);
    bodyEl.append(...(kids as unknown as (Node | string)[]));
  }
  const footEl = h('div', { class: 'dialog-f' });
  if (opts.footer) footEl.append(opts.footer);
  dialog.append(bodyEl, footEl);
  overlay.append(dialog);
  overlay.addEventListener('pointerdown', e => { if (e.target === overlay) close(); });
  $('#modalRoot').append(overlay);
  /* The scrim reaches its resting alpha one frame after the overlay is in
     the DOM, so the background-color transition has a start value to
     animate from. */
  requestAnimationFrame(() => overlay.classList.add('shown'));

  function close(): void {
    if (currentModal && currentModal.overlay === overlay) currentModal = null;
    /* The dialog fades out before the overlay goes: a modal that vanishes
       in one step reads as a cut, while a fade reads as dismissal.

       The overlay stops taking pointer events immediately — it is on its
       way out, and a click that lands on it in the next 200ms must reach
       the app underneath, not a dead scrim. `aria-modal` is dropped for
       the same reason: a modal that is leaving must not keep the screen
       reader's focus trapped in it.

       The scrim's alpha transitions back to transparent on its own (the
       `shown` class goes away), and the overlay is removed when the
       dialog's exit animation ends. */
    overlay.style.pointerEvents = 'none';
    overlay.classList.remove('shown');
    dialog.removeAttribute('aria-modal');
    dialog.classList.add('motion-exit-pop');
    /* The overlay carries no exit animation of its own: it is full-screen,
       and an opacity animation on it re-composites the whole window on
       every frame (measured: the dialog's p95 frame time was 27.5ms with
       an opacity-faded scrim and 20.8ms when the scrim's own alpha
       changed instead). Its alpha is already transitioning back to
       transparent, so it only has to be gone when the dialog's exit
       finishes. */
    dialog.addEventListener('animationend', (ev: Event) => {
      if ((ev as AnimationEvent).animationName === 'motion-pop-out') overlay.remove();
    });
    window.setTimeout(() => overlay.remove(), 300);
    if (opts.onClose) opts.onClose();
  }
  currentModal = { close, overlay, body: bodyEl, foot: footEl };

  const first = bodyEl.querySelector('input,textarea,select,[role="combobox"]') || footEl.querySelector('.primary,.btn');
  if (first) setTimeout(() => (first as HTMLElement).focus(), 0);
  return { close, overlay, body: bodyEl, foot: footEl };
}

export function field(label: string, control: HTMLElement): HTMLElement {
  if (control.matches('.select-input') && !control.hasAttribute('aria-label')) control.setAttribute('aria-label', label);
  return h('div', { class: 'field' }, h('label', {}, label), control);
}
