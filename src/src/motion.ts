/* ---------------- motion switch ----------------
   The app's own "Motion" preference, layered on top of the OS
   preference. Two gates decide whether a surface animates:

     1. the OS asked for reduced motion  -> never animate
     2. the user turned Motion off        -> never animate

   The switch is written as a class on <html> (`motion-off`), which
   zeroes the duration tokens in styles/05-motion.css. Nothing here
   needs to know which surfaces animate — the stylesheet does that.

   The OS preference is read live: a user who flips the system
   setting while the app is open sees the change without a restart. */

import type { Prefs } from '../shared/types';

const OFF = 'motion-off';

/* Marks a surface whose animation has finished. The stylesheet uses it to
   drop the compositor promotion the animation needed — see installRelease(). */
const SETTLED = 'motion-settled';

/* Absent = motion on. The pref is only present when the user has
   touched the switch, so an existing bentomux.json keeps animating. */
export function motionEnabled(value?: Prefs['motion']): boolean {
  return value !== false;
}

/* True when the OS asks for less movement. Re-read on every call so
   the answer stays correct after a live system change. */
export function systemPrefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Apply the motion preference to the document.
 *
 * `motion-off` is set when the user turned motion off. The OS
 * preference is handled in CSS (the media query zeroes the same
 * tokens), so it needs no class here — but the class still reflects
 * the user's own choice, which is what Settings shows.
 */
export function applyMotionPref(value?: Prefs['motion']): void {
  const root = document.documentElement;
  root.classList.toggle(OFF, !motionEnabled(value));
}

/* ---------------- entrance and exit helpers ----------------
   The stylesheet owns the timing; these helpers only decide *when*
   a surface enters, and when a departing one is actually removed.

   An exit animation needs the element to stay in the DOM until it
   has finished, so `exitThenRemove` waits for the animation and
   falls back to a timer if the animation never fires (a hidden
   window, reduced motion, a detached element). */

/**
 * Replay an animation that may already be on the element.
 *
 * Adding a class that is already present changes nothing, so a surface
 * that keeps its class between two paints would animate only the first
 * time. Removing the class, forcing a style recalc, and adding it back
 * restarts the animation.
 */
export function replay(el: HTMLElement, kind: string): void {
  el.classList.remove(kind);
  /* a forced recalc between the two class changes: without it the browser
     coalesces both into one style pass and sees no change at all */
  void el.offsetWidth;
  /* the promotion was dropped when the last animation finished; the new one
     needs it back */
  el.classList.remove(SETTLED);
  el.classList.add(kind);
}

/**
 * Drop `will-change` once the animation it was there for has finished.
 *
 * `will-change` asks the browser to keep an element on its own compositor
 * layer, which is what makes the first frames of an animation cheap. But a
 * layer that is never demoted is composited on EVERY frame of the app from
 * then on — including the frames the WebGL terminal repaints.
 *
 * Measured in WKWebView (the engine the app ships on): the terminal page
 * and the Settings section kept their promoted layer for as long as they
 * lived, and dropping it once the animation was over removed the only
 * dropped frame in a 73-frame terminal stream.
 *
 * The listeners are delegated, so every animated surface is covered however
 * it was started — a class the renderer adds, a CSS rule, a stagger. The
 * animation's own class stays, so the surface keeps its final position and
 * colour; only the promotion is undone.
 */
function installRelease(): void {
  /* A new animation starts: the surface needs its promotion back. This runs
     before the next paint, so the layer is in place for the first frame. */
  document.addEventListener('animationstart', (ev: Event) => {
    const el = ev.target as HTMLElement | null;
    if (!el || el === document.body) return;
    el.classList.remove(SETTLED);
  }, true);
  const settle = (ev: Event): void => {
    const el = ev.target as HTMLElement | null;
    if (!el || el === document.body) return;
    el.classList.add(SETTLED);
  };
  document.addEventListener('animationend', settle, true);
  document.addEventListener('animationcancel', settle, true);
}

installRelease();

/**
 * Play an exit animation and remove the element when it is done.
 *
 * `animationName` must match the keyframe the stylesheet applies, so
 * an unrelated animation ending on the element does not remove it
 * early. The timer is the safety net: it fires even when the
 * animation is suppressed (motion off, reduced motion) or the
 * element is never painted.
 */
export function exitThenRemove(el: HTMLElement, kind: string, animationName: string, timeoutMs = 400): void {
  el.classList.add(kind);
  let removed = false;
  const remove = (): void => {
    if (removed) return;
    removed = true;
    el.remove();
  };
  el.addEventListener('animationend', (ev: Event) => {
    if ((ev as AnimationEvent).animationName === animationName) remove();
  });
  window.setTimeout(remove, timeoutMs);
}

/**
 * Play an exit animation and resolve when it is done.
 *
 * The difference from exitThenRemove: this one waits, so a caller
 * can rebuild the DOM after the element has finished leaving. When
 * motion is off the promise resolves at once — there is nothing to
 * wait for, and the caller must not pay for an animation that will
 * not play.
 */
export function playExit(el: HTMLElement, kind: string, animationName: string, timeoutMs = 400): Promise<void> {
  if (motionSuppressed()) return Promise.resolve();
  return new Promise<void>(resolve => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve();
    };
    el.addEventListener('animationend', (ev: Event) => {
      if ((ev as AnimationEvent).animationName === animationName) finish();
    });
    window.setTimeout(finish, timeoutMs);
    el.classList.add(kind);
  });
}

/**
 * True when nothing should animate: the user turned motion off, or
 * the OS asked for reduced motion.
 */
export function motionSuppressed(): boolean {
  if (document.documentElement.classList.contains('motion-off')) return true;
  return systemPrefersReducedMotion();
}

/* ---------------- content swaps ----------------
   Almost every "the view changed" moment in the app is the same
   operation: empty a host element and put something else in it. The
   Settings section switch, the agent sub-tabs, the diff that arrives
   after git answers, the plugin list — all of them are that one
   operation, and before the motion layer each one was a hard cut.

   `swapContent` makes it one operation everywhere, so no transition
   can be forgotten: the host is emptied, the new children go in, and
   they arrive with motion.

   The entrance is a fade with a small lift. A lift reads as
   direction ("this came from below"), which is what makes a swap
   feel like movement rather than a blink.
 */

/** The entrance a swapped region gets: a fade with a small lift. */
export const SWAP_ENTER = 'motion-swap-in';

export function swapContent(host: HTMLElement, ...children: Array<Node | string | null | undefined>): void {
  host.replaceChildren(...children.filter((c): c is Node | string => c != null));
  const target = children.find((c): c is HTMLElement => c instanceof HTMLElement);
  if (target) enterSwap(target);
}

/**
 * Play the swap entrance on an element that just entered the DOM.
 *
 * The class is removed first: the same host is often swapped twice in
 * a row (a list redraws, then its content arrives), and adding a
 * class that is already there changes nothing — the second swap would
 * not animate at all.
 */
export function enterSwap(el: HTMLElement): void {
  replay(el, SWAP_ENTER);
}
